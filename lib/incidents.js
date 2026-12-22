// incidents.js — Concrete, auditable "caught in the act" incident receipts (v0.6.1).
//
// Instead of asking users to trust opaque vanity scores ("efficiency 90/100" or
// estimated tokens saved), MemLedger logs each verifiable interception event
// (rollback risk blocked, error matched historical fix, contract caught regression,
// duplicate work refused) to `docs/.memledger/incidents.jsonl`.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageRoot } from './vault.js'

export const INCIDENTS_RELATIVE = join('docs', '.memledger', 'incidents.jsonl')
export const VALID_INCIDENT_KINDS = new Set([
  'rollback-guard',
  'failure-recall',
  'contract-catch',
  'duplicate-block',
])

const KIND_LABELS = {
  'rollback-guard': '防倒车拦截',
  'failure-recall': '报错秒召回',
  'contract-catch': '契约抓真错',
  'duplicate-block': '拦重复造轮子',
}

function incidentsPathOf(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), INCIDENTS_RELATIVE)
}

/**
 * Append a concrete incident receipt (best-effort, never throws into callers).
 */
export function recordIncident(workspaceRoot, input = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return null
  const kind = VALID_INCIDENT_KINDS.has(input.kind) ? input.kind : ''
  if (!kind) return null
  const record = {
    kind,
    entryId: String(input.entryId || ''),
    anchor: String(input.anchor || ''),
    detail: String(input.detail || '').slice(0, 200),
    evidence: String(input.evidence || '').slice(0, 160),
    ts: input.ts || new Date().toISOString(),
  }
  try {
    const p = incidentsPathOf(workspaceRoot)
    const dir = dirname(p)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(p, JSON.stringify(record) + '\n', 'utf-8')
    return record
  } catch {
    return null
  }
}

export function readIncidents(workspaceRoot, options = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return []
  const p = incidentsPathOf(workspaceRoot)
  if (!existsSync(p)) return []
  const days = Number.isFinite(options.days) && options.days > 0 ? options.days : 0
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const cutoffMs = days > 0 ? nowMs - days * 86_400_000 : 0
  const out = []
  try {
    for (const line of readFileSync(p, 'utf-8').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const rec = JSON.parse(trimmed)
        if (!rec || !VALID_INCIDENT_KINDS.has(rec.kind)) continue
        if (cutoffMs > 0) {
          const tsMs = Date.parse(rec.ts)
          if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue
        }
        out.push(rec)
      } catch { /* ignore malformed line */ }
    }
  } catch {
    return []
  }
  return out
}

export function summarizeIncidents(workspaceRoot, options = {}) {
  const days = Number.isFinite(options.days) && options.days > 0 ? Math.floor(options.days) : 7
  const list = readIncidents(workspaceRoot, { days, nowMs: options.nowMs })
  const byKind = {
    'rollback-guard': 0,
    'failure-recall': 0,
    'contract-catch': 0,
    'duplicate-block': 0,
  }
  for (const rec of list) {
    byKind[rec.kind] = (byKind[rec.kind] || 0) + 1
  }
  const recent = list.slice(-5).reverse()
  const summary = {
    ok: true,
    days,
    total: list.length,
    byKind,
    recent,
    message: '',
  }
  summary.message = formatIncidentReceipt(summary)
  return summary
}

export function formatIncidentReceipt(summary) {
  if (!summary || summary.total === 0) {
    return `🧾 最近 ${summary?.days ?? 7} 天抓现行账单：0 条真实拦截事件（尚未触发防倒车/报错召回/契约失败；不会用估算数字凑数）。`
  }
  const b = summary.byKind || {}
  const lines = [
    `🧾 最近 ${summary.days} 天抓现行账单：共 ${summary.total} 次真实拦截` +
      `（防倒车 ${b['rollback-guard'] || 0} / 报错秒召回 ${b['failure-recall'] || 0} / 契约抓真错 ${b['contract-catch'] || 0} / 拦重复 ${b['duplicate-block'] || 0}）`,
  ]
  for (const rec of (summary.recent || []).slice(0, 3)) {
    const label = KIND_LABELS[rec.kind] || rec.kind
    const ref = [rec.entryId, rec.anchor].filter(Boolean).join(' · ')
    const desc = rec.detail || rec.evidence || ''
    lines.push(`  - [${label}] ${ref}${desc ? ` — ${desc}` : ''}`)
  }
  return lines.join('\n')
}
