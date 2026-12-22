// evidence-chain.js — Action evidence, missed-write ledger, falsifiable predictions,
// supporting evidence bundles, and tiered conflict mediation (#3, #18, #24, #27).
//
// All sidecar stores stay under `docs/.memledger/` so `docs/变更台账.md` and
// `approvedSha256` remain 100% invariant.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { resolveStorageRoot } from './vault.js'
import { hasProbe } from './fact-claims.js'

export const MISSED_WRITES_RELATIVE = join('docs', '.memledger', 'missed-writes.jsonl')
export const PREDICTIONS_RELATIVE = join('docs', '.memledger', 'predictions.jsonl')

function appendJsonl(filePath, record) {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf-8')
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return []
  const out = []
  for (const line of readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed))
    } catch { /* skip malformed line */ }
  }
  return out
}

/* ----------------------------------------------------- #3/#18 action basis -- */

/**
 * Evaluate whether an entry carries verifiable action evidence (`basis`, `commit`,
 * `signals`, `probe`, or runnable `verify`). Pure & non-mutating.
 */
export function evaluateActionEvidence(entry) {
  if (!entry || typeof entry !== 'object') {
    return { hasEvidence: false, score: 0, kinds: [], missing: ['entry'] }
  }
  const kinds = []
  if (typeof entry.basis === 'string' && entry.basis.trim().length > 0) kinds.push('basis')
  if (typeof entry.commit === 'string' && entry.commit.trim().length > 0 && entry.commit.trim() !== '无' && entry.commit.trim() !== 'HEAD') {
    kinds.push('commit')
  }
  if (Array.isArray(entry.signals) && entry.signals.length > 0) kinds.push('signals')
  if ((typeof entry.probe === 'string' && entry.probe.trim().length > 0) || hasProbe(entry.verify || '')) {
    kinds.push('probe')
  }
  if (typeof entry.verify === 'string' && entry.verify.trim().length > 0 && entry.verify.trim() !== '无' && entry.verify.trim() !== '自动记录') {
    kinds.push('verify')
  }
  const missing = []
  if (!kinds.includes('commit') && !kinds.includes('basis')) missing.push('basis-or-commit')
  if (!kinds.includes('probe') && !kinds.includes('verify')) missing.push('verify-or-probe')
  return {
    hasEvidence: kinds.length > 0,
    strong: kinds.length >= 2,
    score: Math.min(1, kinds.length / 3),
    kinds,
    missing,
  }
}

/* ------------------------------------------------- #18 missed-write ledger -- */

export function recordMissedWrite(workspaceRoot, { anchor = '', summary = '', reason = 'not-recorded', ts } = {}) {
  const filePath = join(resolveStorageRoot(workspaceRoot), MISSED_WRITES_RELATIVE)
  const id = `MW-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
  const record = {
    id,
    event: 'missed',
    anchor: String(anchor || ''),
    summary: String(summary || ''),
    reason: String(reason || ''),
    ts: ts || new Date().toISOString(),
  }
  appendJsonl(filePath, record)
  return record
}

export function resolveMissedWrite(workspaceRoot, missedId, { entryId = '', note = '', ts } = {}) {
  const filePath = join(resolveStorageRoot(workspaceRoot), MISSED_WRITES_RELATIVE)
  const record = {
    id: String(missedId),
    event: 'resolved',
    entryId: String(entryId || ''),
    note: String(note || ''),
    ts: ts || new Date().toISOString(),
  }
  appendJsonl(filePath, record)
  return record
}

export function listMissedWrites(workspaceRoot) {
  const filePath = join(resolveStorageRoot(workspaceRoot), MISSED_WRITES_RELATIVE)
  const events = readJsonl(filePath)
  const byId = new Map()
  for (const ev of events) {
    if (!ev || !ev.id) continue
    if (ev.event === 'missed') {
      byId.set(ev.id, { ...ev, resolved: false })
    } else if (ev.event === 'resolved' && byId.has(ev.id)) {
      byId.set(ev.id, { ...byId.get(ev.id), resolved: true, resolvedBy: ev.entryId, resolvedAt: ev.ts })
    }
  }
  const all = [...byId.values()]
  return {
    open: all.filter((r) => !r.resolved),
    resolved: all.filter((r) => r.resolved),
    total: all.length,
  }
}

/* ------------------------------------------- #24 falsifiable expectations -- */

/**
 * Evaluate a prediction strictly: never report an unmeasured outcome as confirmed.
 */
export function evaluatePrediction(prediction) {
  if (!prediction || typeof prediction !== 'object') {
    return { status: 'unmeasured', falsified: false, reason: 'missing prediction' }
  }
  if (prediction.actual === undefined || prediction.actual === null || prediction.actual === '') {
    return { status: 'unmeasured', falsified: false, reason: 'no measured outcome yet' }
  }
  const expected = prediction.expected
  const actual = prediction.actual
  if (expected === actual || String(expected).trim() === String(actual).trim()) {
    return { status: 'confirmed', falsified: false, reason: 'actual matches expected' }
  }
  return {
    status: 'falsified',
    falsified: true,
    reason: `expected=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)}`,
  }
}

export function recordPrediction(workspaceRoot, entryId, { expected, actual = null, metric = '', note = '', ts } = {}) {
  const filePath = join(resolveStorageRoot(workspaceRoot), PREDICTIONS_RELATIVE)
  const evaluation = evaluatePrediction({ expected, actual })
  const record = {
    entryId: String(entryId || ''),
    metric: String(metric || ''),
    expected: expected ?? null,
    actual: actual ?? null,
    verdict: evaluation.status,
    note: String(note || ''),
    ts: ts || new Date().toISOString(),
  }
  appendJsonl(filePath, record)
  return record
}

export function readPredictions(workspaceRoot, entryId = '') {
  const filePath = join(resolveStorageRoot(workspaceRoot), PREDICTIONS_RELATIVE)
  const list = readJsonl(filePath)
  return entryId ? list.filter((r) => r.entryId === entryId) : list
}

/* ------------------------ #27 evidence assembly & tiered conflict delivery -- */

/**
 * Assemble the raw, bounded supporting evidence bundle for an entry BEFORE any
 * synthesis (arXiv 2612.30089: assembled evidence adds utility before reconstruction).
 */
export function assembleEvidenceBundle(entry, extras = {}) {
  if (!entry || typeof entry !== 'object') {
    return { entryId: '', evidence: [], evidenceStatus: 'missing' }
  }
  const evidence = []
  if (typeof entry.commit === 'string' && entry.commit.trim() && entry.commit.trim() !== '无' && entry.commit.trim() !== 'HEAD') {
    evidence.push({ kind: 'commit', value: entry.commit.trim() })
  }
  if (typeof entry.basis === 'string' && entry.basis.trim()) {
    evidence.push({ kind: 'basis', value: entry.basis.trim() })
  }
  if (typeof entry.probe === 'string' && entry.probe.trim()) {
    evidence.push({ kind: 'probe', value: entry.probe.trim() })
  }
  if (Array.isArray(entry.signals)) {
    for (const sig of entry.signals.slice(0, 6)) {
      if (sig) evidence.push({ kind: 'signal', value: String(sig) })
    }
  }
  if (Array.isArray(extras.supersedesIds) && extras.supersedesIds.length > 0) {
    evidence.push({ kind: 'supersedes', value: extras.supersedesIds.slice(0, 6) })
  }
  if (extras.revokedBy) {
    evidence.push({ kind: 'revokedBy', value: String(extras.revokedBy) })
  }
  return {
    entryId: entry.id || '',
    anchor: entry.anchor || '',
    date: entry.date || '',
    evidence,
    evidenceStatus: evidence.length > 0 ? 'backed' : 'unbacked',
  }
}

/**
 * Tiered conflict mediation (arXiv 2612.29776):
 *   - Strict default (`includeAgentExplanation: false`): structured facts only,
 *     preventing plausible wrong rationales from pulling the gate into correlated failure.
 *   - Opt-in (`includeAgentExplanation: true`): includes `why` prose alongside an
 *     explicit distrust warning.
 */
export function formatConflictMediation(entryA, entryB, options = {}) {
  const includeExplanation = options?.includeAgentExplanation === true
  const factOf = (e) => ({
    id: e?.id || '',
    date: e?.date || '',
    effectiveFrom: e?.effectiveFrom || e?.date || '',
    status: e?.status || '',
    authority: e?.authority || 'agent',
    anchor: e?.anchor || '',
    commit: e?.commit || '',
    ...(includeExplanation ? { agentExplanation: String(e?.why || '') } : {}),
  })
  return {
    tier: includeExplanation ? 'with-explanation' : 'strict-facts-only',
    warning: includeExplanation
      ? '⚠️ 已包含 agent 自述解释：请先核对结构化事实，警惕合理解释导致的关联误判（correlated failure）。'
      : '',
    entries: [factOf(entryA), factOf(entryB)],
  }
}

/** Utility export for tests needing atomic rewrite on JSONL sidecars. */
export function rewriteJsonlAtomic(filePath, records) {
  const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '')
  writeFileAtomic(filePath, body)
}
