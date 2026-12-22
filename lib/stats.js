// stats.js — session-level effectiveness statistics for MemLedger.
//
// Tracks how many times each tool is called, what verdicts ledger_check
// returns, how many rollback risks are caught, and how much context budget
// is saved by the codebase map cache. These numbers answer the question
// "is the plugin actually working, and is it working well?"
//
// The stats object lives in the plugin process (one per DSH session fork),
// and is exposed through:
//   - Every tool's output (a compact `_stats` summary)
//   - The `/api/memledger/status` route (full stats dump)
//   - The client view (visual health indicators)
//
// Persistence: stats are periodically flushed to a JSON file alongside the
// ledger (docs/.memledger-stats.json) so that accumulated effectiveness
// data survives process restarts and can be reviewed across sessions.
//
// Design: append-only counters + a ring buffer of recent events. No locks
// needed because Node is single-threaded and the harness serialises tool
// calls within a session.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { modelRegistry } from './ml-model.js'
import { resolveStorageRoot } from './vault.js'

/**
 * @typedef {Object} ToolCallEvent
 * @property {string} tool - Tool name
 * @property {number} ts - Timestamp (ms)
 * @property {string} [verdict] - For ledger_check: the verdict
 * @property {boolean} [cached] - For ledger_map: whether cache was hit
 * @property {boolean} [refused] - For ledger_add: whether duplicate was caught
 */

const MAX_RECENT_EVENTS = 50
const FLUSH_INTERVAL_MS = 60_000  // flush every 60s
const STATS_FILENAME = '.memledger-stats.json'

class SessionStats {
  constructor() {
    this.startedAt = Date.now()

    // Per-tool call counts
    this.calls = {
      ledger_map: 0,
      ledger_check: 0,
      ledger_search: 0,
      ledger_add: 0,
      ledger_requirement: 0,
      ledger_verify: 0,
      ledger_suite: 0,
      ledger_bootstrap: 0,
    }

    // ledger_map effectiveness
    this.mapCacheHits = 0
    this.mapCacheMisses = 0

    // ledger_check effectiveness — these are the core value metrics
    this.checkVerdicts = {
      'rollback-risk': 0,
      'repeated-repair': 0,
      'already-done': 0,
      'shelved': 0,
      'foreign-anchor': 0,
      'unrecorded': 0,
    }
    this.checkPathsScanned = 0
    this.checkEntriesMatched = 0
    this.checkRiskyBlocked = 0  // times a risky verdict was returned

    // ledger_add effectiveness
    this.addRecorded = 0
    this.addDuplicatesBlocked = 0  // collision guard fired

    // ledger_verify effectiveness
    this.verifyRuns = 0
    this.verifyAnchorsMissing = 0

    // Separate hit vs adoption/push metrics (v0.2.0: measurable recall)
    this.searchHits = 0
    this.searchAdopted = 0
    this.historicalReads = 0
    this.failureHits = 0
    this.failurePushes = 0
    this.injectedBytesHistory = []
    this.toolSchemaBytes = 0
    this.ruleLintViolations = 0
    this.toolRegistrationFailures = []
    this.toolOutputSanitized = 0
    this.templateEscaped = 0
    this.writeNotLanded = 0
    this.recallExportFailed = 0
    this.scopeFiltered = 0
    this.secretFindings = {}
    this.writeConflicts = []
    this.ruleCoverageGaps = 0
    this.ruleRecovery = 'unknown'
    this.injectionCostHistory = []
    this.searchCited = 0
    this.citedEntryIds = new Set()
    this.influenced = 0
    this.deliveryMode = 'full'
    this.shadowHits = 0
    // CoEvo-RSI (arXiv 2610.25078): Turn-Level Interface Mismatch Rate (TIMR)
    this.interfaceTurns = 0
    this.interfaceMismatches = 0
    this.mismatchByKind = {}
    this.pairingStats = {}
    /** Entry ids already delivered in this session (binding rows bypass this). */
    this.deliveredEntryIds = new Set()
    /** Number of write/add operations since last ledger_check hit per path. */
    this.writesSinceLastCheck = new Map()
    /** Open post-hit windows for Failure-to-Recall outcome tracking. */
    this._hintWindows = []
    /** Pending check advisories awaiting behavioral outcome (avoided vs overridden). */
    this._pendingAdvisories = []
    /** Per-program last failed case ids for detecting regressions caught/resolved. */
    this._lastProgramFailed = new Map()
    /** Cached 8-dim ML feature vectors per entryId from recent ledger_check calls. */
    this._checkFeaturesByEntry = new Map()
    /** Normalized path -> recent entryIds for suite/outcome attribution. */
    this._pathToEntryIds = new Map()
    /** Arm-level outcome comparison (full vs shadow) for automated ROI eval. */
    this.shadowStats = {
      fullOutcomes: 0,
      fullErrors: 0,
      shadowOutcomes: 0,
      shadowErrors: 0,
    }
    /** Adversarial review run & subagent dispatch counters. */
    this.adversarialReviews = {
      total: 0,
      passed: 0,
      challenged: 0,
      needsEvidence: 0,
      subagentRuns: 0,
    }

    // Verified outcome feedback (separates exposure from actual project impact)
    this.feedback = {
      resolvedAfterHint: 0,
      repeatAfterHint: 0,
      avoidedEdits: 0,
      overriddenWarnings: 0,
      adoptedChecks: 0,
      contractRegressionsCaught: 0,
      regressionsResolved: 0,
      noisyEntries: {},
    }

    // Cross-session cumulative stats (loaded from disk)
    this.cumulative = {
      totalCalls: 0,
      riskyBlocked: 0,
      addRecorded: 0,
      duplicatesBlocked: 0,
      sessionsCount: 0,
      // Value quantification cumulative fields
      rollbacksPrevented: 0,
      duplicateWorkSaved: 0,
      decisionsPreserved: 0,
      shelvedRespected: 0,
      tokensEstimatedSaved: 0,
      hoursEstimatedSaved: 0,
      // Verified outcome cumulative fields
      resolvedAfterHint: 0,
      repeatAfterHint: 0,
      avoidedEdits: 0,
      overriddenWarnings: 0,
      adoptedChecks: 0,
      contractRegressionsCaught: 0,
      regressionsResolved: 0,
    }

    // Value quantification — makes MemLedger's impact tangible
    this.value = {
      rollbacksPrevented: 0,     // ledger_check found rollback-risk
      duplicateWorkSaved: 0,     // ledger_check found already-done + repeated-repair
      decisionsPreserved: 0,     // ledger_add successfully recorded a decision
      shelvedRespected: 0,       // ledger_check found shelved (respected a shelved decision)
      tokensEstimatedSaved: 0,   // rough estimate of tokens saved
      hoursEstimatedSaved: 0,    // rough estimate of human hours saved
    }

    // Recent event ring buffer
    /** @type {ToolCallEvent[]} */
    this.recentEvents = []

    // Persistence state
    this.root = null
    this._persistPath = null
    this._flushTimer = null
    this._flushSoon = null
    this._dirty = false
  }

  /**
   * Bind to a workspace root for persistence.
   * Loads existing cumulative stats from disk and starts periodic flushing.
   */
  bindWorkspace(root) {
    if (!root || typeof root !== 'string') return

    this.root = root
    const statsPath = join(resolveStorageRoot(root), 'docs', STATS_FILENAME)
    this._persistPath = statsPath

    // Load existing cumulative stats
    try {
      if (existsSync(statsPath)) {
        const raw = readFileSync(statsPath, 'utf-8')
        const saved = JSON.parse(raw)
        if (saved && typeof saved.cumulative === 'object') {
          Object.assign(this.cumulative, saved.cumulative)
        }
        if (saved && typeof saved.shadowStats === 'object') {
          Object.assign(this.shadowStats, saved.shadowStats)
        }
        if (saved && typeof saved.adversarialReviews === 'object') {
          Object.assign(this.adversarialReviews, saved.adversarialReviews)
        }
        if (saved && typeof saved.feedback === 'object' && saved.feedback.noisyEntries && typeof saved.feedback.noisyEntries === 'object') {
          this.feedback.noisyEntries = { ...saved.feedback.noisyEntries }
        }
        if (saved && typeof saved.diagnostics === 'object') {
          const d = saved.diagnostics
          if (Number.isFinite(d.interfaceTurns)) this.interfaceTurns = d.interfaceTurns
          if (Number.isFinite(d.interfaceMismatches)) this.interfaceMismatches = d.interfaceMismatches
          if (d.mismatchByKind && typeof d.mismatchByKind === 'object') this.mismatchByKind = { ...d.mismatchByKind }
          if (Number.isFinite(d.writeNotLanded)) this.writeNotLanded = d.writeNotLanded
          if (Number.isFinite(d.recallExportFailed)) this.recallExportFailed = d.recallExportFailed
          if (Number.isFinite(d.ruleCoverageGaps)) this.ruleCoverageGaps = d.ruleCoverageGaps
        }
        // Also restore historical session summaries
        if (Array.isArray(saved.sessionHistory)) {
          this._sessionHistory = saved.sessionHistory.slice(-20)  // keep last 20 sessions
        }
      }
    } catch {
      // Corrupted file — start fresh
    }

    // Increment session counter
    this.cumulative.sessionsCount += 1

    // Start periodic flush (unref so it doesn't keep the process alive)
    if (!this._flushTimer) {
      this._flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS)
      if (this._flushTimer.unref) this._flushTimer.unref()
    }
  }

  /**
   * Mark stats dirty and schedule a debounced flush.
   *
   * A restart can happen immediately after a tool call, so waiting for the
   * 60s interval loses the session summary. Debouncing keeps write volume low
   * (one write per burst of calls) while making the persisted history fresh.
   */
  _touch() {
    this._dirty = true
    if (!this._persistPath) return
    if (this._flushSoon) return
    this._flushSoon = setTimeout(() => {
      this._flushSoon = null
      this.flush()
    }, 500)
    if (this._flushSoon.unref) this._flushSoon.unref()
  }

  /** Record a tool invocation. */
  recordCall(tool, meta = {}) {
    if (tool in this.calls) {
      this.calls[tool] += 1
    }
    this.cumulative.totalCalls += 1
    this._touch()

    /** @type {ToolCallEvent} */
    const event = { tool, ts: Date.now(), ...meta }
    this.recentEvents.push(event)
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.shift()
    }
  }

  /** Record a ledger_check result. */
  recordCheckResult(verdicts, telemetry) {
    for (const v of verdicts) {
      if (v.verdict in this.checkVerdicts) {
        this.checkVerdicts[v.verdict] += 1
      }
      if (v.verdict === 'rollback-risk' || v.verdict === 'repeated-repair') {
        this.checkRiskyBlocked += 1
        this.cumulative.riskyBlocked += 1
      }

      // Value quantification per verdict type
      if (v.verdict === 'rollback-risk') {
        this.value.rollbacksPrevented += 1
        this.value.hoursEstimatedSaved += 0.5     // avoiding a production incident investigation
        this.cumulative.rollbacksPrevented += 1
        this.cumulative.hoursEstimatedSaved += 0.5
      }
      if (v.verdict === 'already-done' || v.verdict === 'repeated-repair') {
        this.value.duplicateWorkSaved += 1
        this.value.tokensEstimatedSaved += 2000    // avoiding a redundant implementation
        this.cumulative.duplicateWorkSaved += 1
        this.cumulative.tokensEstimatedSaved += 2000
      }
      if (v.verdict === 'shelved') {
        this.value.shelvedRespected += 1
        this.value.hoursEstimatedSaved += 0.25     // avoiding a dead-end attempt
        this.cumulative.shelvedRespected += 1
        this.cumulative.hoursEstimatedSaved += 0.25
      }
      // Every meaningful check hit saves a blind grep scan
      if (v.verdict !== 'unrecorded') {
        this.value.tokensEstimatedSaved += 500
        this.cumulative.tokensEstimatedSaved += 500
      }
    }
    this.checkPathsScanned += verdicts.length
    if (telemetry) {
      this.checkEntriesMatched += (telemetry.matched || 0)
    }
    this._touch()
  }

  /** Record a ledger_map cache hit/miss. */
  recordMapResult(cached) {
    if (cached) this.mapCacheHits += 1
    else this.mapCacheMisses += 1
    this._touch()
  }

  /** Record a ledger_add result. */
  recordAddResult(ok, refused) {
    if (ok) {
      this.addRecorded += 1
      this.cumulative.addRecorded += 1
      this.value.decisionsPreserved += 1
      this.cumulative.decisionsPreserved += 1
    }
    if (refused) {
      this.addDuplicatesBlocked += 1
      this.cumulative.duplicatesBlocked += 1
    }
    this._touch()
  }

  /** Record a ledger_verify result. */
  recordVerifyResult(missingCount) {
    this.verifyRuns += 1
    this.verifyAnchorsMissing += missingCount
    this._touch()
  }

  /** Record search hits (separate from adoption). */
  recordSearchHits(count, meta = null) {
    if (meta && meta.deliveryMode === 'shadow') {
      if (count > 0) this.shadowHits += count
      this._touch()
      return
    }
    if (count > 0) {
      this.searchHits += count
      if (meta && meta.cue) {
        this.recentEvents.push({
          tool: 'ledger_search',
          ts: Date.now(),
          cue: String(meta.cue),
          hits: count,
        })
        if (this.recentEvents.length > 50) this.recentEvents.shift()
      }
      this._touch()
    }
  }

  /** Record explicit adoption of a surfaced entry. */
  recordAdopted(count = 1) {
    if (count > 0) {
      this.searchAdopted += count
      this._touch()
    }
  }

  /** Record historical reads (`all=true` superseded rows or `asOf` replay) separately from adoption. */
  recordHistoricalRead(count = 1) {
    if (count > 0) {
      this.historicalReads += count
      this._touch()
    }
  }

  /** Record true model citation of delivered entries via `[L<n>]` / `ledger_cite`. */
  recordCited(count = 1, entryIds = []) {
    if (count > 0) {
      this.searchCited += count
      if (Array.isArray(entryIds)) {
        for (const id of entryIds) {
          if (id) this.citedEntryIds.add(String(id))
        }
      }
      this._touch()
    }
  }

  /** Record behavioral influence (3rd stage of funnel: delivered -> adopted -> influenced). */
  recordInfluenced(count = 1) {
    if (count > 0) {
      this.influenced += count
      this._touch()
    }
  }

  /** Record one tool turn for TIMR denominator & optional Model-Harness pairing. */
  recordToolTurn(toolName = '', ok = true, pairing = null) {
    this.interfaceTurns += 1
    if (pairing && (pairing.model || pairing.variant)) {
      const key = `${String(pairing.model || 'unknown')}|${String(pairing.variant || 'default')}`
      const cur = this.pairingStats[key] ?? { turns: 0, mismatches: 0, cited: 0 }
      cur.turns += 1
      this.pairingStats[key] = cur
    }
    if (ok) this._touch()
  }

  /**
   * Record an interface violation (unknown tool, bad args, input_required,
   * line-number-banned, protocol mismatch) for CoEvo-RSI TIMR diagnostics.
   */
  recordInterfaceMismatch(toolName = '', kind = 'invalid-args', pairing = null) {
    this.interfaceMismatches += 1
    const k = String(kind || 'invalid-args')
    this.mismatchByKind[k] = (this.mismatchByKind[k] ?? 0) + 1
    if (pairing && (pairing.model || pairing.variant)) {
      const key = `${String(pairing.model || 'unknown')}|${String(pairing.variant || 'default')}`
      const cur = this.pairingStats[key] ?? { turns: 0, mismatches: 0, cited: 0 }
      cur.mismatches += 1
      this.pairingStats[key] = cur
    }
    this._touch()
  }

  timrStats() {
    const turns = this.interfaceTurns
    const mismatches = this.interfaceMismatches
    const status = turns < 10 ? 'insufficient' : 'ready'
    const rate = turns > 0 ? Number((mismatches / turns).toFixed(4)) : 0
    const pairings = {}
    for (const [k, v] of Object.entries(this.pairingStats)) {
      pairings[k] = {
        ...v,
        timr: v.turns > 0 ? Number((v.mismatches / v.turns).toFixed(4)) : 0,
      }
    }
    return {
      status,
      turns,
      mismatches,
      rate,
      byKind: { ...this.mismatchByKind },
      pairings,
    }
  }

  /** Record failure-echo hit vs actual push (separate counts). */
  recordFailureEcho(hit, pushed, meta = null) {
    if (hit) this.failureHits += 1
    if (pushed) {
      this.failurePushes += 1
      if (meta && meta.entryId && meta.sig) {
        this._hintWindows.push({
          entryId: String(meta.entryId),
          sig: String(meta.sig),
          toolName: String(meta.toolName || ''),
          callsLeft: Number.isFinite(meta.windowCalls) ? meta.windowCalls : 5,
          expiresAt: Date.now() + (Number.isFinite(meta.windowMs) ? meta.windowMs : 120_000),
        })
        if (this._hintWindows.length > 20) this._hintWindows.shift()
      }
    }
    if (hit || pushed) this._touch()
  }

  recordCheckFeature(entryId, features, path = '') {
    if (!entryId || entryId === '__unrecorded__' || !Array.isArray(features)) return
    const id = String(entryId)
    this._checkFeaturesByEntry.set(id, features.slice(0, 8))
    if (this._checkFeaturesByEntry.size > 40) {
      const firstKey = this._checkFeaturesByEntry.keys().next().value
      if (firstKey !== undefined) this._checkFeaturesByEntry.delete(firstKey)
    }
    if (typeof path === 'string' && path.trim()) {
      const norm = path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
      let set = this._pathToEntryIds.get(norm)
      if (!set) {
        set = new Set()
        this._pathToEntryIds.set(norm, set)
      }
      set.add(id)
      if (this._pathToEntryIds.size > 40) {
        const firstPath = this._pathToEntryIds.keys().next().value
        if (firstPath !== undefined) this._pathToEntryIds.delete(firstPath)
      }
    }
  }

  _updateMlOutcome(entryIds, label, meta = {}) {
    if (!this.root || !Array.isArray(entryIds) || entryIds.length === 0) return
    try {
      const model = modelRegistry.get(this.root)
      if (!model) return
      let updated = 0
      const seen = new Set()
      for (const rawId of entryIds) {
        const id = String(rawId || '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const feats = this._checkFeaturesByEntry.get(id)
        if (feats) {
          model.update(feats, label, meta)
          updated += 1
        }
      }
      if (updated > 0 && ((model.sampleCount >= 15 && model.sampleCount <= 25) || model.sampleCount % 5 === 0)) {
        model.save(this.root)
      }
    } catch {
      // ML feedback is best-effort
    }
  }

  recordAdversarialReview({ verdict = '', subagent = false } = {}) {
    this.adversarialReviews.total += 1
    if (verdict === 'pass') this.adversarialReviews.passed += 1
    else if (verdict === 'challenged') this.adversarialReviews.challenged += 1
    else if (verdict === 'needs-evidence') this.adversarialReviews.needsEvidence += 1
    if (subagent) this.adversarialReviews.subagentRuns += 1
    this._touch()
  }

  observeDeliveryOutcome({ deliveryMode = 'full', isError = false } = {}) {
    if (deliveryMode === 'shadow') {
      this.shadowStats.shadowOutcomes += 1
      if (isError) this.shadowStats.shadowErrors += 1
    } else {
      this.shadowStats.fullOutcomes += 1
      if (isError) this.shadowStats.fullErrors += 1
    }
    this._touch()
  }

  /**
   * Observe a subsequent non-ledger tool execution to close open Failure-to-Recall
   * hint windows (`resolvedAfterHint` vs `repeatAfterHint`) and pending check advisories.
   */
  observeToolOutcome({ isError = false, sig = '', toolName = '', writtenPath = '', deliveryMode = '' } = {}) {
    const now = Date.now()
    let changed = false
    const effectiveMode = deliveryMode === 'shadow' || deliveryMode === 'full'
      ? deliveryMode
      : (this.deliveryMode === 'shadow' ? 'shadow' : '')
    if (effectiveMode) {
      this.observeDeliveryOutcome({ deliveryMode: effectiveMode, isError })
    }

    // 1. Evaluate open Failure-to-Recall hint windows
    const remainingWindows = []
    for (const w of this._hintWindows) {
      if (isError && sig && w.sig === sig && now <= w.expiresAt && w.callsLeft > 0) {
        this.feedback.repeatAfterHint += 1
        this.cumulative.repeatAfterHint += 1
        const rec = this.feedback.noisyEntries[w.entryId] ?? { repeatAfterHint: 0, overridden: 0 }
        rec.repeatAfterHint += 1
        this.feedback.noisyEntries[w.entryId] = rec
        this._updateMlOutcome([w.entryId], 0, { source: 'hint-repeat', weight: 1.2 })
        changed = true
        continue
      }
      if (!isError && toolName && w.toolName && w.toolName === toolName) {
        this.feedback.resolvedAfterHint += 1
        this.cumulative.resolvedAfterHint += 1
        this._updateMlOutcome([w.entryId], 1, { source: 'hint-resolved', weight: 1.2 })
        changed = true
        continue
      }
      w.callsLeft -= 1
      if (now > w.expiresAt || w.callsLeft <= 0) {
        this.feedback.resolvedAfterHint += 1
        this.cumulative.resolvedAfterHint += 1
        this._updateMlOutcome([w.entryId], 1, { source: 'hint-resolved', weight: 1.0 })
        changed = true
        continue
      }
      remainingWindows.push(w)
    }
    this._hintWindows = remainingWindows

    // 2. Evaluate pending ledger_check advisories against file writes / non-edits
    const normWritten = String(writtenPath || '').replace(/\\/g, '/').toLowerCase()
    const remainingAdvisories = []
    for (const adv of this._pendingAdvisories) {
      const advPath = String(adv.path || '').replace(/\\/g, '/').toLowerCase()
      if (normWritten && advPath && (normWritten === advPath || normWritten.endsWith('/' + advPath))) {
        const isWarnedEdit = adv.verdict === 'shelved' || adv.verdict === 'rollback-risk' || adv.verdict === 'repeated-repair'
        if (isWarnedEdit || (adv.verdict === 'already-done' && isError)) {
          this.feedback.overriddenWarnings += 1
          this.cumulative.overriddenWarnings += 1
          for (const id of adv.entryIds) {
            if (!id || id === '__unrecorded__') continue
            const rec = this.feedback.noisyEntries[id] ?? { repeatAfterHint: 0, overridden: 0 }
            rec.overridden += 1
            this.feedback.noisyEntries[id] = rec
          }
          this._updateMlOutcome(adv.entryIds, 0, { source: 'advisory-overridden', weight: 1.0 })
          changed = true
          continue
        }
      }
      adv.callsLeft -= 1
      if (adv.callsLeft <= 0) {
        if (['shelved', 'already-done', 'rollback-risk', 'repeated-repair'].includes(adv.verdict)) {
          this.feedback.avoidedEdits += 1
          this.cumulative.avoidedEdits += 1
          this._updateMlOutcome(adv.entryIds, 1, { source: 'advisory-avoided', weight: 1.0 })
          changed = true
        }
        continue
      }
      remainingAdvisories.push(adv)
    }
    this._pendingAdvisories = remainingAdvisories

    if (changed) this._touch()
  }

  /** Register an actionable ledger_check advisory to measure behavioral follow-through. */
  recordCheckAdvisory(path, verdict, entryIds = []) {
    if (!path || !['shelved', 'already-done', 'rollback-risk', 'anchor-rotated', 'repeated-repair'].includes(verdict)) {
      return
    }
    const norm = String(path).replace(/\\/g, '/')
    this._pendingAdvisories = this._pendingAdvisories.filter((a) => a.path !== norm)
    this._pendingAdvisories.push({
      path: norm,
      verdict,
      entryIds: Array.isArray(entryIds) ? entryIds.map(String) : [],
      callsLeft: 5,
      ts: Date.now(),
    })
    if (this._pendingAdvisories.length > 20) this._pendingAdvisories.shift()
    this._touch()
  }

  /** Record whether a prior check warning was adopted or force-overridden during ledger_add. */
  recordCheckOutcome(entryIds = [], overridden = false) {
    if (overridden) {
      this.feedback.overriddenWarnings += 1
      this.cumulative.overriddenWarnings += 1
      for (const id of entryIds) {
        if (!id || id === '__unrecorded__') continue
        const rec = this.feedback.noisyEntries[id] ?? { repeatAfterHint: 0, overridden: 0 }
        rec.overridden += 1
        this.feedback.noisyEntries[id] = rec
      }
    } else {
      this.feedback.adoptedChecks += 1
      this.cumulative.adoptedChecks += 1
    }
    this._touch()
  }

  /** Record verifiable regression catches & resolutions from ledger_suite runs. */
  recordSuiteRunOutcome(program, runResult, suiteCases = []) {
    if (!program || !runResult) return
    const prevFailed = this._lastProgramFailed.get(program) ?? new Set()
    const caseWeightById = new Map(suiteCases.map((c) => [c.id, Number(c.weight ?? 1)]))
    const caseById = new Map(suiteCases.map((c) => [c.id, c]))
    const results = Array.isArray(runResult.cases) ? runResult.cases : []
    const nowFailed = new Set()
    let caughtHighWeight = false

    const entryIdsForCase = (caseId) => {
      const def = caseById.get(caseId)
      if (!def) return []
      const ids = []
      if (typeof def.from === 'string' && /^CL-\d{8}-\d+/.test(def.from)) {
        ids.push(def.from)
      }
      for (const cov of def.covers || []) {
        const norm = String(cov).split('::')[0].replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
        const mapped = this._pathToEntryIds.get(norm)
        if (mapped) ids.push(...mapped)
      }
      return ids
    }

    for (const c of results) {
      if (!c.ok) {
        nowFailed.add(c.id)
        if ((caseWeightById.get(c.id) ?? 1) >= 3) {
          caughtHighWeight = true
        }
        this._updateMlOutcome(entryIdsForCase(c.id), 0, { source: 'suite-regression', weight: 1.5 })
      } else if (prevFailed.has(c.id)) {
        this.feedback.regressionsResolved += 1
        this.cumulative.regressionsResolved += 1
        this._updateMlOutcome(entryIdsForCase(c.id), 1, { source: 'suite-resolved', weight: 1.5 })
      }
    }
    if (caughtHighWeight) {
      this.feedback.contractRegressionsCaught += 1
      this.cumulative.contractRegressionsCaught += 1
    }
    this._lastProgramFailed.set(program, nowFailed)
    this._touch()
  }

  /** Record rule-lint violation count during injection. */
  recordRuleLintViolation(count = 1) {
    if (count > 0) {
      this.ruleLintViolations += count
      this._touch()
    }
  }

  /** Record injected rule block byte size for p95/mean tracking. */
  recordInjectedBytes(bytes) {
    if (Number.isFinite(bytes) && bytes >= 0) {
      this.injectedBytesHistory.push(bytes)
      if (this.injectedBytesHistory.length > 50) this.injectedBytesHistory.shift()
      this._touch()
    }
  }

  /** Record total tool schema byte cost at registration. */
  recordToolSchemaBytes(bytes) {
    if (Number.isFinite(bytes) && bytes >= 0) {
      this.toolSchemaBytes = bytes
    }
  }

  recordToolRegistrationFailure(name, reason) {
    this.toolRegistrationFailures.push({
      name: String(name || '<unknown>'),
      reason: String(reason || ''),
      ts: Date.now(),
    })
    if (this.toolRegistrationFailures.length > 20) this.toolRegistrationFailures.shift()
    this._touch()
  }

  recordToolOutputSanitized(n = 1) {
    if (Number.isFinite(n) && n > 0) {
      this.toolOutputSanitized += n
      this._touch()
    }
  }

  recordTemplateEscaped(n = 1) {
    if (Number.isFinite(n) && n > 0) {
      this.templateEscaped += n
      this._touch()
    }
  }

  recordWriteNotLanded() {
    this.writeNotLanded += 1
    this._touch()
  }

  recordRecallExportFailed() {
    this.recallExportFailed += 1
    this._touch()
  }

  recordScopeFiltered(n = 1) {
    if (Number.isFinite(n) && n > 0) {
      this.scopeFiltered += n
      this._touch()
    }
  }

  recordSecretFinding(category, count = 1) {
    if (!category || !Number.isFinite(count) || count <= 0) return
    const key = String(category)
    this.secretFindings[key] = (this.secretFindings[key] ?? 0) + count
    this._touch()
  }

  recordWriteConflict(entryId, reason = '') {
    this.writeConflicts.push({
      entryId: String(entryId || ''),
      reason: String(reason || ''),
      ts: Date.now(),
    })
    if (this.writeConflicts.length > 20) this.writeConflicts.shift()
    this._touch()
  }

  recordRuleCoverageGap(n = 1) {
    if (Number.isFinite(n) && n > 0) {
      this.ruleCoverageGaps += n
      this._touch()
    }
  }

  recordRuleRecovery(state) {
    if (typeof state === 'string' && state) {
      this.ruleRecovery = state
      this._touch()
    }
  }

  recordInjectionCost(bytes, blocks = 1) {
    if (Number.isFinite(bytes) && bytes >= 0) {
      this.injectionCostHistory.push({ bytes, blocks: Number.isFinite(blocks) ? blocks : 1, ts: Date.now() })
      if (this.injectionCostHistory.length > 50) this.injectionCostHistory.shift()
      this._touch()
    }
  }

  injectionCostStats() {
    const count = this.injectionCostHistory.length
    if (count < 20) {
      return { status: 'insufficient', count, minRequired: 20, recent20Mean: null, p95: null }
    }
    const recent = this.injectionCostHistory.slice(-20).map((x) => x.bytes)
    const sorted = [...recent].sort((a, b) => a - b)
    const mean = Math.round(recent.reduce((a, b) => a + b, 0) / recent.length)
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))]
    return { status: 'ready', count, recent20Mean: mean, p95 }
  }

  injectedBytesStats() {
    if (this.injectedBytesHistory.length === 0) return { count: 0, mean: 0, p95: 0, last: 0 }
    const sorted = [...this.injectedBytesHistory].sort((a, b) => a - b)
    const sum = sorted.reduce((acc, n) => acc + n, 0)
    const p95Idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))
    return {
      count: sorted.length,
      mean: Math.round(sum / sorted.length),
      p95: sorted[p95Idx],
      last: this.injectedBytesHistory[this.injectedBytesHistory.length - 1],
    }
  }

  /** Total tool calls across all tools. */
  get totalCalls() {
    return Object.values(this.calls).reduce((sum, n) => sum + n, 0)
  }

  /** How long the plugin has been active (seconds). */
  get uptimeSeconds() {
    return Math.round((Date.now() - this.startedAt) / 1000)
  }

  /**
   * Effectiveness score: 0–100.
   *
   * Measures whether the plugin is being used AND producing value.
   * A score of 0 means "not doing anything"; 100 means "fully engaged
   * and catching real problems."
   *
   * Components:
   *  - Usage (40%): are the tools being called at all?
   *  - Coverage (30%): is the ledger being maintained (add calls)?
   *  - Protection (30%): are checks catching real issues?
   */
  get effectivenessScore() {
    // Usage: have the core tools been called?
    const usageScore = Math.min(100,
      (this.calls.ledger_check > 0 ? 30 : 0) +
      (this.calls.ledger_map > 0 ? 20 : 0) +
      (this.calls.ledger_add > 0 ? 25 : 0) +
      (this.calls.ledger_search > 0 ? 15 : 0) +
      (this.calls.ledger_verify > 0 ? 10 : 0)
    )

    // Coverage: are decisions being recorded?
    const coverageScore = this.addRecorded > 0
      ? Math.min(100, this.addRecorded * 20 + (this.addDuplicatesBlocked > 0 ? 20 : 0))
      : 0

    // Protection: are checks finding things?
    const totalChecks = Object.values(this.checkVerdicts).reduce((s, n) => s + n, 0)
    const meaningfulChecks = totalChecks - this.checkVerdicts.unrecorded
    const protectionScore = totalChecks > 0
      ? Math.min(100, Math.round((meaningfulChecks / totalChecks) * 80) + (this.checkRiskyBlocked > 0 ? 20 : 0))
      : 0

    return Math.round(usageScore * 0.4 + coverageScore * 0.3 + protectionScore * 0.3)
  }

  /**
   * Compact summary string for tool output.
   * Shows the most important numbers in a single line.
   */
  toCompactSummary() {
    const parts = [`📊 MemLedger 会话统计`]
    parts.push(`调用 ${this.totalCalls} 次`)

    if (this.checkRiskyBlocked > 0) {
      parts.push(`🛡️ 拦截 ${this.checkRiskyBlocked} 次倒车/重复风险`)
    }
    if (this.addDuplicatesBlocked > 0) {
      parts.push(`🚫 挡住 ${this.addDuplicatesBlocked} 次重复入册`)
    }
    if (this.mapCacheHits > 0) {
      parts.push(`⚡ 地图缓存命中 ${this.mapCacheHits}/${this.mapCacheHits + this.mapCacheMisses}`)
    }
    if (this.addRecorded > 0) {
      parts.push(`📝 沉淀 ${this.addRecorded} 条决策`)
    }

    // Value quantification highlights
    if (this.value.rollbacksPrevented > 0) {
      parts.push(`🛡️ 阻止 ${this.value.rollbacksPrevented} 次潜在倒车`)
    }
    if (this.value.duplicateWorkSaved > 0) {
      parts.push(`♻️ 避免 ${this.value.duplicateWorkSaved} 次重复劳动`)
    }
    if (this.value.tokensEstimatedSaved > 0) {
      parts.push(`⚡ 约省 ${Math.round(this.value.tokensEstimatedSaved / 1000)}k tokens`)
    }
    const verifiedPositive =
      this.feedback.resolvedAfterHint +
      this.feedback.avoidedEdits +
      this.feedback.adoptedChecks +
      this.feedback.regressionsResolved
    if (verifiedPositive > 0) {
      parts.push(`✅ 实证有效 ${verifiedPositive} 次`)
    }
    if (this.feedback.repeatAfterHint > 0) {
      parts.push(`🔁 提示后复发 ${this.feedback.repeatAfterHint} 次`)
    }
    if (this.interfaceTurns >= 10 && this.interfaceMismatches > 0) {
      const pct = Math.round((this.interfaceMismatches / this.interfaceTurns) * 1000) / 10
      parts.push(`⚠️ 接口错配 ${pct}%`)
    }

    const score = this.effectivenessScore
    const grade = score >= 80 ? '🟢' : score >= 50 ? '🟡' : score >= 20 ? '🟠' : '🔴'
    parts.push(`效能 ${grade} ${score}/100`)

    // Show cumulative if there's cross-session history
    if (this.cumulative.sessionsCount > 1) {
      parts.push(`(累计 ${this.cumulative.sessionsCount} 会话, ${this.cumulative.totalCalls} 调用, ${this.cumulative.riskyBlocked} 拦截)`)
    }

    return parts.join(' | ')
  }

  /**
   * Full stats object for API responses.
   */
  toJSON() {
    let mlSummary = null
    try {
      if (this.root) {
        const model = modelRegistry.get(this.root)
        if (model) mlSummary = model.summary()
      }
    } catch {
      // ML summary is best-effort
    }

    return {
      startedAt: this.startedAt,
      uptimeSeconds: this.uptimeSeconds,
      totalCalls: this.totalCalls,
      effectivenessScore: this.effectivenessScore,
      calls: { ...this.calls },
      map: {
        cacheHits: this.mapCacheHits,
        cacheMisses: this.mapCacheMisses,
        cacheHitRate: this.mapCacheHits + this.mapCacheMisses > 0
          ? Math.round((this.mapCacheHits / (this.mapCacheHits + this.mapCacheMisses)) * 100)
          : null,
      },
      check: {
        verdicts: { ...this.checkVerdicts },
        pathsScanned: this.checkPathsScanned,
        entriesMatched: this.checkEntriesMatched,
        riskyBlocked: this.checkRiskyBlocked,
      },
      add: {
        recorded: this.addRecorded,
        duplicatesBlocked: this.addDuplicatesBlocked,
        writeNotLanded: this.writeNotLanded,
        recallExportFailed: this.recallExportFailed,
        writeConflicts: [...this.writeConflicts],
      },
      verify: {
        runs: this.verifyRuns,
        anchorsMissing: this.verifyAnchorsMissing,
        secretFindings: { ...this.secretFindings },
      },
      recall: {
        delivered: this.searchHits,
        expanded: this.searchAdopted,
        cited: this.searchCited,
        citedUnique: this.citedEntryIds.size,
        influenced: this.influenced,
        searchHits: this.searchHits,
        searchAdopted: this.searchAdopted,
        historicalReads: this.historicalReads,
        shadowHits: this.shadowHits,
        scopeFiltered: this.scopeFiltered,
        failureHits: this.failureHits,
        failurePushes: this.failurePushes,
      },
      budget: {
        toolSchemaBytes: this.toolSchemaBytes,
        injectedBytes: this.injectedBytesStats(),
        injectionCost: this.injectionCostStats(),
        timr: this.timrStats(),
        ruleRecovery: this.ruleRecovery,
        ruleLintViolations: this.ruleLintViolations,
        ruleCoverageGaps: this.ruleCoverageGaps,
        toolRegistrationFailures: [...this.toolRegistrationFailures],
        toolOutputSanitized: this.toolOutputSanitized,
        templateEscaped: this.templateEscaped,
      },
      feedback: {
        ...this.feedback,
        noisyEntries: { ...this.feedback.noisyEntries },
        openHintWindows: this._hintWindows.length,
      },
      shadowStats: { ...this.shadowStats },
      adversarialReviews: { ...this.adversarialReviews },
      value: { ...this.value },
      ml: mlSummary,
      cumulative: { ...this.cumulative },
      root: this.root,
      sessionHistory: Array.isArray(this._sessionHistory) ? this._sessionHistory.slice(-10) : [],
      recentEvents: this.recentEvents.slice(-20),
    }
  }

  /**
   * Flush current stats to disk.
   * Safe to call often — only writes when dirty and path is bound.
   */
  flush() {
    if (!this._dirty || !this._persistPath) return

    const sessionSummary = {
      startedAt: this.startedAt,
      endedAt: Date.now(),
      totalCalls: this.totalCalls,
      score: this.effectivenessScore,
      riskyBlocked: this.checkRiskyBlocked,
      addRecorded: this.addRecorded,
    }

    const history = Array.isArray(this._sessionHistory) ? this._sessionHistory : []
    // Only add if this session had any activity
    if (this.totalCalls > 0) {
      // Replace the last entry if it's from this same session
      const lastIdx = history.findIndex(h => h.startedAt === this.startedAt)
      if (lastIdx >= 0) {
        history[lastIdx] = sessionSummary
      } else {
        history.push(sessionSummary)
      }
    }
    // Keep only last 50 sessions
    while (history.length > 50) history.shift()

    const payload = {
      version: 1,
      cumulative: { ...this.cumulative },
      shadowStats: { ...this.shadowStats },
      adversarialReviews: { ...this.adversarialReviews },
      feedback: {
        noisyEntries: { ...this.feedback.noisyEntries },
      },
      diagnostics: {
        interfaceTurns: this.interfaceTurns,
        interfaceMismatches: this.interfaceMismatches,
        mismatchByKind: { ...this.mismatchByKind },
        writeNotLanded: this.writeNotLanded,
        recallExportFailed: this.recallExportFailed,
        ruleCoverageGaps: this.ruleCoverageGaps,
      },
      sessionHistory: history,
      lastFlush: new Date().toISOString(),
    }

    try {
      const dir = dirname(this._persistPath)
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true })
      }
      writeFileSync(this._persistPath, JSON.stringify(payload, null, 2), 'utf-8')
      this._dirty = false
      this._sessionHistory = history
    } catch {
      // Write failures are non-fatal — stats are not critical data
    }
  }

  /**
   * Stop the flush timer and do a final flush.
   */
  dispose() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer)
      this._flushTimer = null
    }
    if (this._flushSoon) {
      clearTimeout(this._flushSoon)
      this._flushSoon = null
    }
    this.flush()
  }
}

/**
 * Registry that manages per-workspace SessionStats instances.
 *
 * Each workspace root gets its own stats so that different projects
 * show independent effectiveness numbers in the GUI.
 */
class StatsRegistry {
  constructor() {
    /** @type {Map<string, SessionStats>} normalized root → stats */
    this._byRoot = new Map()
    /** Fallback instance when root is unknown. */
    this._default = new SessionStats()
  }

  /**
   * Normalize a root path to a stable map key.
   * On Windows, drives are lowercased and backslashes converted to forward slashes
   * so that `D:\foo` and `d:/foo` resolve to the same instance.
   */
  _key(root) {
    if (typeof root !== 'string' || root.length === 0) return ''
    return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }

  /**
   * Get (or create) the stats instance for a workspace root.
   * If root is empty/undefined, returns the default instance.
   */
  get(root) {
    const key = this._key(root)
    if (!key) return this._default

    let stats = this._byRoot.get(key)
    if (!stats) {
      stats = new SessionStats()
      stats.bindWorkspace(root)
      this._byRoot.set(key, stats)
    }
    rememberActiveRoot(root)
    return stats
  }

  /**
   * Bind a specific workspace root (used during init).
   * Ensures the instance exists and is bound for persistence.
   */
  bind(root) {
    return this.get(root)
  }

  /**
   * Flush and dispose all instances.
   */
  dispose() {
    for (const stats of this._byRoot.values()) {
      stats.dispose()
    }
    this._default.dispose()
  }
}

/**
 * Pointer file recording the workspace that most recently ran a ledger tool.
 *
 * The GUI read routes may arrive without a session id (the client cannot always
 * prove which conversation is rendering). Without this pointer they fall back
 * to `process.cwd()` — the DSH profile directory — and show a different
 * workspace's (usually empty) counters. Recording the last active root keeps
 * "what the agent just wrote" and "what the dashboard reads" on the same path.
 */
const ACTIVE_ROOT_FILENAME = 'memledger-last-root.json'
let _lastRememberedKey = ''

function activeRootPointerPath() {
  if (process.env.DSH_HOME) {
    return join(process.env.DSH_HOME, ACTIVE_ROOT_FILENAME)
  }
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  if (!home) return null
  const dshDir = join(home, '.dsh')
  if (existsSync(dshDir)) {
    return join(dshDir, ACTIVE_ROOT_FILENAME)
  }
  return join(home, '.memledger', ACTIVE_ROOT_FILENAME)
}

function rememberActiveRoot(root) {
  if (typeof root !== 'string' || root.length === 0) return
  // Never let ephemeral smoke-test fixtures hijack the user's active root pointer.
  if (/[\\/]\.tmp-/.test(root)) return
  const key = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (key === _lastRememberedKey) return
  const path = activeRootPointerPath()
  if (path === null) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ root, ts: Date.now() }, null, 2), 'utf-8')
    _lastRememberedKey = key
  } catch {
    // Pointer is an optimisation only; never fail a tool call over it
  }
}

/**
 * Read the workspace recorded by {@link rememberActiveRoot}.
 * @returns {string | undefined} an absolute root, or undefined when unknown/stale
 */
export function readActiveRoot(maxAgeMs = 24 * 60 * 60 * 1000) {
  const path = activeRootPointerPath()
  if (path === null) return undefined
  try {
    if (!existsSync(path)) return undefined
    const saved = JSON.parse(readFileSync(path, 'utf-8'))
    if (typeof saved?.root !== 'string' || saved.root.length === 0) return undefined
    if (typeof saved.ts === 'number' && Date.now() - saved.ts > maxAgeMs) return undefined
    return saved.root
  } catch {
    return undefined
  }
}

/** Singleton registry: one per DSH process, holds per-workspace stats. */
export const statsRegistry = new StatsRegistry()

/**
 * Legacy default instance for backward compatibility.
 * @deprecated Use `statsRegistry.get(root)` instead.
 */
export const sessionStats = statsRegistry._default

export { SessionStats, StatsRegistry }
