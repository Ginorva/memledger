// dsh-memledger — ledger_check tool.
//
// Pre-change check: surfaces existing decisions for paths about to be modified.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LedgerManager, reconcilePending } from '../ledger-manager.js'
import { anchorFreshness, anchorPathsOf, normalizePath, pathInScope, samePath, scopeOf, symbolOf } from '../anchors.js'
import { supersessionMap, entryKey, conflictingEntryKeys, conflictPendingMap } from '../supersede.js'
import { DECAY_IMMUNE_STATUSES, REVOKED_STATUSES, VETO_STATUSES, evidenceGradeOf, scopeIntersects } from '../schema.js'
import { statsRegistry } from '../stats.js'
import { coverRootPath, latestRun, listSuites } from '../suite.js'
import { CFG, effectiveConfigFor, scoreEntry, indexLine, extractCheckFeatures } from '../scoring.js'
import { readRoot, ledgerPathOf, readEntries } from '../workspace-resolver.js'
import { modelRegistry } from '../ml-model.js'
import { ensureRecallExportFresh } from '../recall-export.js'
import { evaluateApproval, canonicalEntryHash } from '../approval.js'
import { readMachineVerified, readAnchorAliases } from '../machine-verify.js'
import { readAdversarialReviews } from '../review.js'
import { escapeTemplateGroups, hasTemplateGroup } from '../template-guard.js'
import { recordIncident } from '../incidents.js'
import { redactSecrets } from '../redact.js'
import { scanEntries } from '../secret-scan.js'
import { readWorkspaceSecurityConfig } from '../vault.js'
import { validityOf } from '../validity.js'
import { coverageOf } from '../rule-coverage.js'
import { citeRegistry } from '../citation.js'

const PENDING = ['未做', '搁置', '待验证', '已回退', '已废弃', '进行中']

function freshnessTierOf(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return 'fresh'
  const ts = new Date(dateStr).getTime()
  if (!Number.isFinite(ts)) return 'fresh'
  const days = Math.max(0, (Date.now() - ts) / 86400000)
  if (days >= 180) return 'lead'
  if (days >= 30) return 'aging'
  return 'fresh'
}

export function checkTool() {
  return {
    name: 'ledger_check',
    description:
      '[只读]改前查历史结论、证据门与防倒车提示。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '仓根。' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '拟改路径。',
        },
        query: { type: 'string', description: '查询词。' },
        scopeKeys: { type: 'array', items: { type: 'string' }, description: '作用域。' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          hasLedger: { type: 'boolean' },
          risky: { type: 'number' },
          pendingWrites: { type: 'number' },
          scopeFiltered: { type: 'number' },
          recallMode: { type: 'string', enum: ['anchor', 'query', 'scope-fallback'] },
          fallbackUsed: { type: 'boolean' },
          evidenceGate: {
            type: 'object',
            properties: {
              sufficient: { type: 'boolean' },
              missing: { type: 'array', items: { type: 'string' } },
              uncertainty: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              binding: { type: 'array', items: { type: 'string' } },
              policyBoundary: { type: 'array', items: { type: 'string' } },
            },
            required: ['sufficient', 'missing', 'binding'],
            additionalProperties: false,
          },
          verdicts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                verdict: {
                  type: 'string',
                  enum: ['rollback-risk', 'anchor-rotated', 'already-done', 'repeated-repair', 'shelved', 'foreign-anchor', 'unrecorded', 'uncovered'],
                },
                entries: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      status: { type: 'string' },
                      title: { type: 'string' },
                      why: { type: 'string' },
                      tradeoff: { type: 'string' },
                      anchor: { type: 'string' },
                      anchorAlive: { type: 'boolean' },
                      anchorStatus: { type: 'string', enum: ['alive', 'dead', 'unknown', 'none'] },
                      anchorFreshness: { type: 'string', enum: ['alive', 'renamed', 'gone', 'unknown', 'none'] },
                      nearestSymbol: { type: 'string' },
                      scopeMatch: { type: 'string' },
                      authority: { type: 'string', enum: ['operator', 'agent', 'tool'] },
                      authorityInferred: { type: 'boolean' },
                      approval: { type: 'string', enum: ['approved', 'pending', 'rejected', 'stale', 'machine-verified'] },
                      approvalInferred: { type: 'boolean' },
                      verifiedBy: { type: 'string' },
                      effectiveStatus: { type: 'string' },
                      reboundTo: { type: 'string' },
                      reviewVerdict: { type: 'string' },
                      writtenBy: { type: 'string' },
                      freshnessTier: { type: 'string', enum: ['fresh', 'aging', 'lead'] },
                      conflict: { type: 'boolean' },
                      scope: { oneOf: [{ type: 'object' }, { type: 'null' }] },
                      supersededBy: { type: 'string' },
                      validity: { type: 'object' },
                      citeTag: { type: 'string' },
                      evidenceGrade: { type: 'string' },
                      actorKind: { type: 'string' },
                      occurredAt: { type: 'string' },
                      effectiveFrom: { type: 'string' },
                      deliveredInSession: { type: 'boolean' },
                      commit: { type: 'string' },
                      date: { type: 'string' },
                    },
                    required: ['id', 'status'],
                    additionalProperties: false,
                  },
                },
                folded: { type: 'number' },
                superseded: { type: 'array', items: { type: 'string' } },
              },
              required: ['path', 'verdict'],
              additionalProperties: false,
            },
          },
          _telemetry: {
            type: 'object',
            properties: {
              totalEntries: { type: 'number' },
              matched: { type: 'number' },
              returned: { type: 'number' },
              folded: { type: 'number' },
              chars: { type: 'number' },
              recallMode: { type: 'string' },
            },
            additionalProperties: false,
          },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const root = readRoot(args, exec)
      const stats = statsRegistry.get(root)
      stats.recordCall('ledger_check')
      const hasLedger = existsSync(ledgerPathOf(root))
      const entries = readEntries(root)
      const supersededBy = supersessionMap(entries)

      // Contract coverage: when a path is guarded by acceptance cases, the check
      // answer must say so — that is the difference between "we already fixed
      // this" and "we can prove it still works". One line per path, no detail.
      const suites = listSuites(root)
      const runCache = new Map()
      const lastRunOf = (program) => {
        if (!runCache.has(program)) runCache.set(program, latestRun(root, program))
        return runCache.get(program)
      }
      const contractHits = (target) => {
        const hits = []
        for (const suite of suites) {
          for (const c of suite.cases) {
            if (c.status === 'retired') continue
            if (c.covers.some((cover) => samePath(coverRootPath(suite.program, cover), target))) {
              hits.push({ program: suite.program, id: c.id, weight: c.weight ?? 1, from: c.from })
            }
          }
        }
        return hits
      }
      const contractsByPath = new Map()

      const rawTargets = Array.isArray(args?.paths)
        ? args.paths.map((value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim()).filter((value) => value.length > 0)
        : []
      const targets = rawTargets.map((value) => normalizePath(value)).filter((value) => value.length > 0)
      if (targets.length === 0) {
        return { ok: false, root, hasLedger, risky: 0, verdicts: [], message: 'ledger_check 需要至少一个 paths 条目。' }
      }

      // P1: Per-call existsSync + anchorFreshness cache — avoids repeating
      // filesystem checks across multiple entries within one ledger_check invocation.
      const existsCache = new Map()
      const cachedExists = (path) => {
        if (existsCache.has(path)) return existsCache.get(path)
        const result = existsSync(path)
        existsCache.set(path, result)
        return result
      }
      const freshnessCache = new Map()
      const cachedAnchorFreshness = (anchorRoot, anchor, commit) => {
        const key = `${anchor}\0${commit || ''}`
        if (freshnessCache.has(key)) return freshnessCache.get(key)
        const res = anchorFreshness(anchorRoot, anchor, { commit })
        freshnessCache.set(key, res)
        return res
      }
      if (!hasLedger) {
        const unrecordedVerdicts = targets.map((path) => ({ path, verdict: 'unrecorded', entries: [] }))
        stats.recordCheckResult(unrecordedVerdicts, null)
        return {
          ok: true,
          root,
          hasLedger: false,
          risky: 0,
          evidenceGate: { sufficient: true, missing: [], uncertainty: null, binding: [], policyBoundary: [] },
          verdicts: unrecordedVerdicts,
          message: `该仓库还没有台账（${root}），所以无从查重。改动之后用 ledger_add 入册，下次就能查了。`,
        }
      }

      // Keep recall export fresh lazily on read if ledger changed
      ensureRecallExportFresh(root)
      const conflictingKeys = conflictingEntryKeys(entries)
      const conflictPending = conflictPendingMap(entries)
      const machineVerifiedMap = readMachineVerified(root)
      const anchorAliasMap = readAnchorAliases(root)
      const reviewsMap = readAdversarialReviews(root)
      const hasExplicitCoverageRules = entries.some(
        (e) => (Array.isArray(e.appliesWhen) && e.appliesWhen.length > 0) || (Array.isArray(e.notWhen) && e.notWhen.length > 0),
      )

      const extra = typeof args?.query === 'string' ? args.query.trim() : ''
      const scopeKeys = Array.isArray(args?.scopeKeys)
        ? args.scopeKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
        : Array.isArray(exec?.scopeKeys)
          ? exec.scopeKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
          : undefined
      const pendingWrites = reconcilePending(root).count
      const effCfg = effectiveConfigFor(root)
      const deliveryMode = exec?.deliveryMode === 'shadow'
        ? 'shadow'
        : exec?.deliveryMode === 'full'
          ? 'full'
          : effCfg.deliveryMode
      stats.deliveryMode = deliveryMode
      if (deliveryMode === 'shadow') {
        const shadowHits = entries.filter((e) =>
          anchorPathsOf(e.anchor).some((path) => rawTargets.some((rt) => samePath(path, normalizePath(rt)) || pathInScope(path, rt))),
        ).length
        stats.recordSearchHits(shadowHits, { deliveryMode: 'shadow' })
        return {
          ok: true,
          root,
          hasLedger: true,
          risky: 0,
          pendingWrites,
          scopeFiltered: 0,
          recallMode: 'anchor',
          fallbackUsed: false,
          evidenceGate: { sufficient: true, missing: [], uncertainty: null, binding: [], policyBoundary: [] },
          verdicts: targets.map((p) => ({ path: p, verdict: 'unrecorded', entries: [], folded: 0, superseded: [] })),
          message: '🛡️ **[预检] 🟢 全新场景，无历史踩坑。（shadow 对照臂）**',
        }
      }
      const verdicts = []
      let totalMatched = 0
      let totalReturned = 0
      let totalFolded = 0
      let scopeFilteredTotal = 0
      let escapedCount = 0
      const secCfg = readWorkspaceSecurityConfig(root)
      const guardText = (val) => {
        const s = redactSecrets(String(val ?? ''), { redactPrivateNet: secCfg.redactPrivateNet })
        if (hasTemplateGroup(s)) {
          escapedCount += 1
          return escapeTemplateGroups(s)
        }
        return s
      }
      const gateMissing = new Set()
      const gateBinding = new Set()
      const gatePolicyBoundary = []
      const gatePolicySeen = new Set()

      for (let ti = 0; ti < targets.length; ti += 1) {
        const target = targets[ti]
        const rawTarget = rawTargets[ti] ?? target
        const pathMatched = entries.filter((entry) =>
          anchorPathsOf(entry.anchor).some((path) => samePath(path, target) || pathInScope(path, rawTarget)),
        )
        // Scope confinement (arXiv 2612.07857): cross-scope entries must not surface or veto.
        const matched = scopeKeys && scopeKeys.length > 0
          ? pathMatched.filter((entry) => {
              if (scopeIntersects(entry, scopeKeys)) return true
              scopeFilteredTotal += 1
              return false
            })
          : pathMatched
        totalMatched += matched.length

        // One question, one answer: entries a later entry already replaced are
        // folded into a count instead of competing with the live one.
        const supersededTargets = matched
          .filter((entry) => supersededBy.has(entryKey(entry)))
          .map((entry) => entry.id)
        const liveMatched = matched.filter((entry) => !supersededBy.has(entryKey(entry)))
        const targetContracts = contractHits(target)
        contractsByPath.set(target, targetContracts)
        const pathHasContract = targetContracts.length > 0 ? 1 : 0
        const pathRepairCount = matched.filter((e) => e.status === '已落地').length
        const pathNegativeCount = matched.filter((e) => DECAY_IMMUNE_STATUSES.has(e.status)).length
        const queryTokens = extra
          ? extra.toLowerCase().split(/[\s,，、;；/]+/).map((t) => t.trim()).filter((t) => t.length >= 2)
          : []

        // v2: Score and sort entries, apply threshold
        const scored = liveMatched.map((entry) => {
          let fresh = cachedAnchorFreshness(root, entry.anchor, entry.commit)
          let reboundTo = ''
          if ((fresh.state === 'renamed' || fresh.state === 'gone') && anchorAliasMap.has(entry.anchor)) {
            const alias = anchorAliasMap.get(entry.anchor)
            if (alias?.to) {
              const aliasFresh = cachedAnchorFreshness(root, alias.to, entry.commit)
              if (aliasFresh.state === 'alive') {
                fresh = aliasFresh
                reboundTo = alias.to
              }
            }
          }
          const status = fresh.pathStatus
          const tier = freshnessTierOf(entry.date)
          const hasExplicitAuth = Boolean(entry.authority)
          const authority = entry.authority || 'agent'
          const writtenBy = entry.authoredBy || (authority === 'operator' ? 'operator' : 'agent')
          const approvalEval = evaluateApproval(entry, { machineVerified: machineVerifiedMap.get(entry.id) })
          const effectiveStatus = (approvalEval.state === 'machine-verified' && approvalEval.promotedStatus)
            ? approvalEval.promotedStatus
            : (entry.status || '')
          const isDeny = VETO_STATUSES.has(effectiveStatus) || authority === 'operator'
          const isBinding = isDeny || approvalEval.state === 'approved' || approvalEval.state === 'machine-verified'
          const eGrade = evidenceGradeOf(entry, { approvalEval })
          const validity = validityOf(entry, {
            supersededBy,
            scopeKeys,
            approvalEval,
            anchorFresh: fresh,
            conflictPending,
          })
          const isConflict = Boolean(entry.conflict) || conflictingKeys.has(entryKey(entry))
          const deliveredInSession = isBinding ? false : stats.deliveredEntryIds.has(entry.id)

          const revRec = reviewsMap.get(entry.id)
          const reviewVerdict = (revRec && revRec.sha256 === canonicalEntryHash(entry)) ? revRec.verdict : ''

          let keywordOverlap = 0
          let bm25Affinity = 0
          if (queryTokens.length > 0) {
            const kws = (entry.keywords || []).map((k) => String(k).toLowerCase())
            const kwHits = queryTokens.filter((qt) => kws.some((k) => k.includes(qt) || qt.includes(k))).length
            keywordOverlap = Number((kwHits / queryTokens.length).toFixed(4))
            const hay = `${entry.title || ''} ${entry.why || ''} ${kws.join(' ')}`.toLowerCase()
            const hayHits = queryTokens.filter((qt) => hay.includes(qt)).length
            bm25Affinity = Number((hayHits / queryTokens.length).toFixed(4))
          }
          const noisyRec = stats.feedback?.noisyEntries?.[entry.id]
          const noisyCount = Number(noisyRec?.repeatAfterHint ?? 0) + Number(noisyRec?.overridden ?? 0)

          const mlCtx = {
            anchorFreshnessState: fresh.state,
            freshnessTier: tier,
            repairCount: pathRepairCount,
            negativeCount: pathNegativeCount,
            keywordOverlap,
            hasContract: pathHasContract,
            bm25Affinity,
            reviewVerdict,
            noisyCount,
          }

          // Extract ML features for this entry and record to recentEvents
          let mlFeatures = null
          try {
            mlFeatures = extractCheckFeatures(entry, target, mlCtx)
            stats.recordCheckFeature(entry.id, mlFeatures, target)
            stats.recentEvents.push({
              tool: 'ledger_check_ml',
              ts: Date.now(),
              entryId: entry.id,
              target,
              features: mlFeatures,
            })
            if (stats.recentEvents.length > 50) stats.recentEvents.shift()
          } catch {
            // ML feature extraction is best-effort
          }

          // Collect evidence-gate findings
          if (isBinding) {
            gateBinding.add(entry.id)
            if (status === 'dead' || fresh.state === 'gone') {
              gateMissing.add('锚点已失效，原结论需重新核对')
            }
          }
          if (reviewVerdict === 'challenged') {
            gateMissing.add('对抗复核质疑该条目因果或证据链')
          }
          if (authority === 'operator' && !gatePolicySeen.has(entry.id)) {
            gatePolicySeen.add(entry.id)
            gatePolicyBoundary.push(`[${entry.id}] writtenBy=${writtenBy}：这是人工否决记录，不得由自动路径改写`)
          }
          if (!entry.verify || entry.verify === '无' || entry.verify === '自动记录') {
            gateMissing.add('该条目缺少验收口径')
          }
          if (isConflict) {
            gateMissing.add('两条结论矛盾，需人工核实')
          }
          if (effectiveStatus === '已落地' && status === 'alive' && (fresh.state === 'gone' || fresh.state === 'renamed')) {
            gateMissing.add('符号锚点已漂移，需核对代码变更')
          }
          if (approvalEval.state === 'pending') {
            gateMissing.add('该条目未经人工批准（approval=pending）')
          } else if (approvalEval.state === 'stale') {
            gateMissing.add(approvalEval.reason || '人工批准的内容已被改动，需重新确认')
          } else if (approvalEval.state === 'rejected') {
            gateMissing.add('该条目已被人工拒绝（approval=rejected）')
          }

          return {
            id: entry.id,
            status: effectiveStatus,
            ...(effectiveStatus !== (entry.status || '') ? { effectiveStatus } : {}),
            title: guardText(entry.title),
            why: guardText(entry.why),
            tradeoff: guardText(entry.tradeoff),
            anchor: entry.anchor || '',
            ...(reboundTo ? { reboundTo } : {}),
            anchorAlive: status === 'alive',
            anchorStatus: status || 'unknown',
            anchorFreshness: fresh.state || 'unknown',
            ...(fresh.nearestSymbol ? { nearestSymbol: fresh.nearestSymbol } : {}),
            ...(fresh.scopeMatch ? { scopeMatch: fresh.scopeMatch } : {}),
            authority,
            authorityInferred: !hasExplicitAuth,
            approval: approvalEval.state || 'pending',
            approvalInferred: Boolean(approvalEval.inferred),
            ...(approvalEval.verifiedBy ? { verifiedBy: approvalEval.verifiedBy } : {}),
            ...(reviewVerdict ? { reviewVerdict } : {}),
            writtenBy,
            freshnessTier: tier,
            conflict: isConflict,
            scope: entry.scope ?? null,
            supersededBy: supersededBy.get(entryKey(entry)) || entry.supersededBy || '',
            validity,
            evidenceGrade: eGrade,
            actorKind: entry.actorKind || 'unknown',
            occurredAt: entry.occurredAt || entry.date || '',
            effectiveFrom: entry.effectiveFrom || entry.date || '',
            deliveredInSession,
            commit: entry.commit || '',
            date: entry.date || '',
            _isDeny: isDeny,
            _isBinding: isBinding,
            _score: scoreEntry(entry, target, mlCtx, root),
          }
        }).sort((a, b) => b._score - a._score)
        const citeTags = citeRegistry.mintForEntries(root, scored)
        for (const item of scored) {
          item.citeTag = citeTags.get(item.id) || ''
        }

        // Split into surfaced vs folded.
        // Binding entries (veto records / operator rules) MUST ALWAYS surface regardless
        // of prior delivery or cap pressure (Loom #2027).
        const bindingDrivers = scored.filter((e) => e._isBinding)
        const verdictDrivers = scored.filter((e) =>
          DECAY_IMMUNE_STATUSES.has(e.status) ||
          e.anchorStatus === 'dead' ||
          e.anchorFreshness === 'gone' ||
          e.anchorFreshness === 'renamed' ||
          e.conflict ||
          PENDING.includes(e.status) ||
          (e.status === '已落地' && e.anchorStatus === 'alive')
        )
        const thresholdSurfaced = scored.filter((e) => e._score >= CFG.scoreThreshold)
        // Merge: binding first, then verdict drivers + threshold-passed, deduplicated
        const surfacedIds = new Set()
        const surfaced = []
        for (const e of bindingDrivers) {
          if (!surfacedIds.has(e.id)) {
            surfacedIds.add(e.id)
            surfaced.push(e)
          }
        }
        for (const e of [...verdictDrivers, ...thresholdSurfaced]) {
          if (!surfacedIds.has(e.id) && surfaced.length < CFG.checkMaxEntries) {
            surfacedIds.add(e.id)
            surfaced.push(e)
          }
        }
        // Track non-binding surfaced entries as delivered in this session
        for (const e of surfaced) {
          if (!e._isBinding) stats.deliveredEntryIds.add(e.id)
        }
        stats.recordSearchHits(surfaced.length)
        const foldedCount = scored.length - surfaced.length
        totalReturned += surfaced.length
        totalFolded += foldedCount

        // Clean up internal properties before returning
        const shaped = surfaced.map(({ _score, _isBinding, _isDeny, ...rest }) => rest)

        const landed = scored.filter((entry) => entry.status === '已落地')
        const deadLanded = landed.filter((entry) => entry.anchorStatus === 'dead')
        const rotatedLanded = landed.filter((entry) =>
          entry.anchorStatus === 'alive' && (entry.anchorFreshness === 'gone' || entry.anchorFreshness === 'renamed')
        )
        const liveLanded = landed.filter((entry) =>
          entry.anchorStatus === 'alive' && entry.anchorFreshness !== 'gone' && entry.anchorFreshness !== 'renamed'
        )
        const foreignLanded = landed.filter((entry) => entry.anchorStatus === 'unknown')
        const pendingEntries = scored.filter((entry) => PENDING.includes(entry.status))

        const bySymbol = new Map()
        for (const entry of liveLanded) {
          const symbol = symbolOf(entry.anchor)
          bySymbol.set(symbol, (bySymbol.get(symbol) ?? 0) + 1)
        }
        const repeatedSymbol = [...bySymbol.values()].some((count) => count >= 2) || supersededTargets.length > 0

        let verdict = 'unrecorded'
        if (deadLanded.length > 0) verdict = 'rollback-risk'
        else if (rotatedLanded.length > 0) verdict = 'anchor-rotated'
        else if (repeatedSymbol) verdict = 'repeated-repair'
        else if (liveLanded.length > 0) verdict = 'already-done'
        else if (pendingEntries.length > 0) verdict = 'shelved'
        else if (foreignLanded.length > 0) verdict = 'foreign-anchor'
        else if (hasExplicitCoverageRules) {
          const cov = coverageOf(entries.filter((e) => !supersededBy.has(entryKey(e))), rawTarget)
          if (cov.uncovered) verdict = 'uncovered'
        }

        verdicts.push({
          path: target,
          verdict,
          entries: shaped,
          ...(foldedCount > 0 ? { folded: foldedCount } : {}),
          ...(supersededTargets.length > 0 ? { superseded: supersededTargets } : {}),
        })
        stats.recordCheckAdvisory(target, verdict, shaped.map((e) => e.id))
        if (verdict === 'rollback-risk' || verdict === 'anchor-rotated' || verdict === 'repeated-repair') {
          recordIncident(root, {
            kind: 'rollback-guard',
            entryId: shaped[0]?.id || '',
            anchor: target,
            detail: `命中 ${verdict}`,
            evidence: shaped[0]?.title || '',
          })
        }

        // Record a per-target ML event so that subsequent ledger_add on this
        // path always produces a training sample, even when no entries matched.
        if (scored.length === 0) {
          try {
            stats.recentEvents.push({
              tool: 'ledger_check_ml',
              ts: Date.now(),
              entryId: '__unrecorded__',
              target,
              features: [0.3, 0.3, 1.0, 0, 0, 0, 0, 0],  // baseline feature vector
            })
            if (stats.recentEvents.length > 50) stats.recentEvents.shift()
          } catch { /* best-effort */ }
        }
      }

      if (scopeFilteredTotal > 0) {
        stats.recordScopeFiltered(scopeFilteredTotal)
      }

      // v2: Keyword-related entries, also scored and budget-limited
      let related = []
      let recallMode = 'anchor'
      let fallbackUsed = false
      if (extra.length > 0) {
        const manager = new LedgerManager(root)
        const alreadyShown = new Set(verdicts.flatMap((verdict) => verdict.entries.map((entry) => entry.id)))
        related = manager
          .search({ query: extra, limit: 6, scopeKeys, excludeSuperseded: true })
          .filter((entry) => !alreadyShown.has(entry.id) && !conflictPending.has(entryKey(entry)) && !REVOKED_STATUSES.has(entry.status))
          .slice(0, 3)
        if (related.length > 0) {
          recallMode = 'query'
        } else if (rawTargets.length > 0) {
          const dirScopeOf = (rt) => {
            const s = scopeOf(rt)
            if (!s) return ''
            if (s.endsWith('/')) return s
            const slash = s.lastIndexOf('/')
            return slash >= 0 ? s.slice(0, slash + 1) : '/'
          }
          const candidates = []
          for (const entry of entries) {
            if (alreadyShown.has(entry.id)) continue
            if (supersededBy.has(entryKey(entry)) || conflictPending.has(entryKey(entry))) continue
            if (scopeKeys && scopeKeys.length > 0 && !scopeIntersects(entry, scopeKeys)) continue
            const hitsScope = anchorPathsOf(entry.anchor).some((p) =>
              rawTargets.some((rt) => pathInScope(p, dirScopeOf(rt))),
            )
            if (hitsScope) {
              candidates.push({ entry, _s: scoreEntry(entry, targets[0] || '', {}, root) })
            }
          }
          candidates.sort((a, b) => b._s - a._s)
          related = candidates.slice(0, 3).map((c) => c.entry)
          if (related.length > 0) {
            recallMode = 'scope-fallback'
            fallbackUsed = true
          }
        }
      }

      const risky = verdicts.filter((verdict) =>
        verdict.verdict === 'rollback-risk' ||
        verdict.verdict === 'anchor-rotated' ||
        verdict.verdict === 'repeated-repair'
      ).length

      const missingList = [...gateMissing]
      const evidenceGate = {
        sufficient: missingList.length === 0,
        missing: missingList,
        uncertainty: missingList.length === 0
          ? null
          : `证据不足以直接定论（${missingList.join('；')}），请先核实再下结论，不要凭推测作答。`,
        binding: [...gateBinding],
        policyBoundary: gatePolicyBoundary,
      }

      // v2: Build compact index-line message instead of full dump
      const lines = verdicts.map((verdict) => {
        const label = {
          'rollback-risk': '🔴 【倒车风险】',
          'anchor-rotated': '🟠 【锚点已漂移】',
          'repeated-repair': '🟡 【重复修复】',
          'already-done': '🟢 【已落地】',
          shelved: '⚠️ 【曾决定不做】',
          'foreign-anchor': '⚪ 【外部仓锚点】',
          unrecorded: '⚪ 【无记录/新场景】',
          uncovered: '⚪ 【未受规则覆盖】',
        }[verdict.verdict]

        let res = `${label} \`${verdict.path}\``

        // v2: Use compact index lines instead of full entry dumps
        for (const entry of verdict.entries) {
          const authTag = entry.authority === 'operator' ? ' [🔒人工]' : ''
          const appTag = entry.approval === 'stale'
            ? ' [🔓批准后内容已改]'
            : entry.approval === 'rejected'
              ? ' [⛔已拒绝]'
              : entry.approval === 'machine-verified'
                ? ` [🤖机器验签:${entry.verifiedBy || 'auto'}]`
                : ''
          const conflictTag = entry.conflict ? ' [⚡冲突]' : ''
          const reviewTag = entry.reviewVerdict === 'challenged' ? ' [⚖️复核质疑]' : ''
          const leadTag = entry.freshnessTier === 'lead' ? ' [⏳线索(>180d)非事实]' : ''
          const citePrefix = entry.citeTag ? `[${entry.citeTag}] ` : ''
          res += '\n  ' + citePrefix + guardText(indexLine(entry)) + authTag + appTag + conflictTag + reviewTag + leadTag
          if (entry.anchorStatus === 'alive' && (entry.anchorFreshness === 'gone' || entry.anchorFreshness === 'renamed')) {
            const sym = symbolOf(entry.anchor)
            const hint = entry.nearestSymbol ? `（近似符号：${entry.nearestSymbol}）` : ''
            const scopeWarn = entry.scopeMatch === 'same-name-other-scope' ? '（符号存在但作用域不符）' : ''
            res += `\n    ↳ 文件在、符号「${sym}」不在${scopeWarn}${hint}，修复可能已被改掉`
          }
          // Only expand tradeoff/restart-condition for negative-memory entries
          if (DECAY_IMMUNE_STATUSES.has(entry.status) && entry.tradeoff && entry.tradeoff !== '无') {
            const tradeSnip = entry.tradeoff.length > 60 ? entry.tradeoff.slice(0, 58) + '…' : entry.tradeoff
            res += `\n    ↳ 重启条件: ${tradeSnip}`
          }
        }
        if (verdict.folded > 0) {
          res += `\n  …另有 ${verdict.folded} 条低相关记录（用 ledger_search 查看）`
        }
        if (verdict.superseded && verdict.superseded.length > 0) {
          res += `\n  ↳ 另有 ${verdict.superseded.length} 轮已被取代（${verdict.superseded.join('、')}），以本条为准`
        }
        const hits = contractsByPath.get(verdict.path) ?? []
        if (hits.length > 0) {
          const byProgram = new Map()
          for (const hit of hits) {
            if (!byProgram.has(hit.program)) byProgram.set(hit.program, [])
            byProgram.get(hit.program).push(hit.id)
          }
          const [program, ids] = [...byProgram.entries()].sort((a, b) => b[1].length - a[1].length)[0]
          const last = lastRunOf(program)
          const shown = ids.slice(0, 3).join('/') + (ids.length > 3 ? ` 等 ${ids.length} 例` : '')
          res += `\n  🧪 契约 ${shown}（${program}${last ? ` · 上次 ${last.score} 分` : ' · 未跑分'}）`
        }
        const hasRollback = verdict.entries.some((entry) => entry.status === '已回退')
        if (hasRollback) {
          const antibodies = hits.filter((h) => (h.weight ?? 1) >= 5)
          if (antibodies.length > 0) {
            res += `\n  🛡️ 倒车抗体已就位：${antibodies.map((h) => h.id).join('/')}（防倒车权重 5）`
          } else {
            res += `\n  🚨 免疫抗体缺失：该路径有历史回退记录，尚未建立防倒车契约！`
          }
        }
        return res
      })

      if (evidenceGate.policyBoundary.length > 0) {
        lines.push('🔒 **权威边界**: ' + evidenceGate.policyBoundary.slice(0, 2).join('；'))
      }
      if (!evidenceGate.sufficient && evidenceGate.uncertainty) {
        lines.push('⚠️ **证据门**: ' + evidenceGate.uncertainty)
      }

      if (related.length > 0) {
        lines.push('\n🔍 **关键词相关**:')
        for (const entry of related) {
          lines.push('  ' + guardText(indexLine(entry)))
        }
        if (recallMode === 'scope-fallback') {
          lines.push('  🔁 关键词未命中，已按路径作用域回退召回（换个词可能更准）')
        }
      }

      const secretScan = scanEntries(entries, { limit: 20, includePrivateNet: secCfg.redactPrivateNet })
      if (secretScan.findings.length > 0) {
        const affectedIds = new Set(secretScan.findings.map((f) => f.entryId)).size
        lines.push(`🔐 本工作区有 ${affectedIds} 条历史条目含疑似凭据（已从导出件中中和，台账原文未改动），执行 ledger_verify action=secrets 查看明细`)
      }

      const headline =
        risky > 0
          ? `🛡️ **[预检] ⚠️ ${risky} 处倒车/漂移/重复修复风险！**`
          : verdicts.every((verdict) => verdict.verdict === 'unrecorded')
            ? '🛡️ **[预检] 🟢 全新场景，无历史踩坑。**'
            : '🛡️ **[预检] ℹ️ 命中历史记录：**'

      // v2: Budget-truncate the message
      let message = headline + (lines.length > 0 ? '\n' + lines.join('\n') : '')
      if (message.length > CFG.checkMaxChars) {
        message = message.slice(0, CFG.checkMaxChars - 30) + '\n…(已截断，用 ledger_search 查完整记录)'
      }

      // v3: Record effectiveness stats
      const telemetry = {
        totalEntries: entries.length,
        matched: totalMatched,
        returned: totalReturned,
        folded: totalFolded,
        chars: message.length,
        recallMode,
      }
      stats.recordCheckResult(verdicts, telemetry)

      // Append compact stats line to message
      if (stats.totalCalls > 1) {
        message += '\n\n' + stats.toCompactSummary()
      }

      // Append ML model status if the model is active
      try {
        const model = modelRegistry.get(root)
        if (model && model.isReady) {
          const summary = model.summary()
          const weightPairs = Object.entries(summary.weights)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')
          message += `\n🤖 ML 模型活跃（${summary.sampleCount} 样本训练，权重：${weightPairs}）`
        }
      } catch {
        // ML status is best-effort
      }

      if (escapedCount > 0) {
        stats.recordTemplateEscaped(escapedCount)
      }

      return {
        ok: true,
        root,
        hasLedger: true,
        risky,
        pendingWrites,
        scopeFiltered: scopeFilteredTotal,
        recallMode,
        fallbackUsed,
        evidenceGate,
        verdicts,
        _telemetry: telemetry,
        message: escapeTemplateGroups(message),
      }
    },
  }
}
