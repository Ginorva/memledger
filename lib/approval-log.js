// approval-log.js — Append-only human confirmation log with real identity (#6).
//
// Preserves every approve/reject decision chronologically in `docs/.memledger/approvals.jsonl`
// instead of overwriting a single mutable column, while keeping the primary ledger's
// `approvedSha256` binding intact.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageRoot } from './vault.js'

export const APPROVAL_LOG_RELATIVE = join('docs', '.memledger', 'approvals.jsonl')

function approvalLogPathOf(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), APPROVAL_LOG_RELATIVE)
}

/**
 * Append an immutable approval/rejection event to `docs/.memledger/approvals.jsonl`.
 */
export function appendApprovalEvent(workspaceRoot, input = {}, options = {}) {
  const entryId = String(input.entryId || '').trim()
  const action = String(input.action || '').trim()
  const actor = String(input.actor || '').trim()
  const actorKind = String(input.actorKind || 'person').trim()
  if (!entryId) return { ok: false, reason: 'missing entryId' }
  if (action !== 'approved' && action !== 'rejected' && action !== 'revoked') {
    return { ok: false, reason: `invalid approval action: ${action}` }
  }
  if (options.requireIdentity !== false) {
    if (!actor || actor === 'unknown') {
      return { ok: false, reason: 'missing real approver identity' }
    }
    if (actorKind === 'agent' || actorKind === 'mcp') {
      return { ok: false, reason: 'agent/mcp cannot record human confirmation' }
    }
  }

  const record = {
    entryId,
    action,
    actor,
    actorKind,
    sha256: String(input.sha256 || ''),
    reason: String(input.reason || ''),
    ts: input.ts || new Date().toISOString(),
  }
  const p = approvalLogPathOf(workspaceRoot)
  const dir = dirname(p)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  appendFileSync(p, JSON.stringify(record) + '\n', 'utf-8')
  return { ok: true, record }
}

/**
 * Read chronological append-only confirmation records (optionally filtered by entryId).
 */
export function readApprovalHistory(workspaceRoot, entryId = '') {
  const p = approvalLogPathOf(workspaceRoot)
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = JSON.parse(trimmed)
      if (!rec || typeof rec.entryId !== 'string') continue
      if (!entryId || rec.entryId === entryId) out.push(rec)
    } catch { /* ignore malformed line */ }
  }
  return out
}

/**
 * Return the latest confirmation event for `entryId` from the append-only log.
 */
export function latestApprovalFromLog(workspaceRoot, entryId) {
  const hist = readApprovalHistory(workspaceRoot, entryId)
  return hist.length > 0 ? hist[hist.length - 1] : null
}
