// validity.js — Read-time validity evaluation (12-09 #1, arXiv 2609.08258v2).
//
// Distinguishes "provenance" (is the entry intact?) from "read-time validity"
// (is this entry still authorized to act as a fact right now?).
// Never modifies `VETO_STATUSES` or `canonicalEntryPayload`.

import { REVOKED_STATUSES, scopeIntersects } from './schema.js'
import { entryKey } from './supersede.js'
import { endOfLocalDay } from './time-util.js'

/**
 * Evaluate the read-time validity state of a ledger entry.
 *
 * @param {object} entry
 * @param {object} [ctx] - `{ supersededBy?, scopeKeys?, approvalEval?, anchorFresh?, conflictPending?, nowMs? }`
 * @returns {{ state: 'valid'|'revoked'|'stale', reason: string, revokedBy?: string, status?: string }}
 */
export function validityOf(entry, ctx = {}) {
  if (!entry || typeof entry !== 'object') {
    return { state: 'stale', reason: 'missing-entry' }
  }

  const ek = entryKey(entry)
  if (ctx.supersededBy instanceof Map && ctx.supersededBy.has(ek)) {
    return {
      state: 'revoked',
      reason: 'superseded',
      revokedBy: ctx.supersededBy.get(ek),
    }
  }
  if (typeof entry.supersededBy === 'string' && entry.supersededBy.trim().length > 0) {
    return {
      state: 'revoked',
      reason: 'superseded',
      revokedBy: entry.supersededBy.trim(),
    }
  }

  if (REVOKED_STATUSES.has(entry.status)) {
    return {
      state: 'revoked',
      reason: 'self-revoked',
      status: entry.status,
    }
  }

  if (typeof entry.invalidAt === 'string' && entry.invalidAt.trim().length > 0) {
    const invMs = endOfLocalDay(entry.invalidAt.trim())
    const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now()
    if (Number.isFinite(invMs) && invMs <= nowMs) {
      return {
        state: 'revoked',
        reason: 'expired',
      }
    }
  }

  if (entry.conflictState === 'pending' || (ctx.conflictPending instanceof Map && ctx.conflictPending.has(ek))) {
    return {
      state: 'stale',
      reason: 'conflict-pending',
    }
  }

  const approvalState = ctx.approvalEval?.state ?? entry.approval
  if (approvalState === 'stale' || approvalState === 'rejected') {
    return {
      state: 'stale',
      reason: `approval-${approvalState}`,
    }
  }

  if (ctx.anchorFresh && (ctx.anchorFresh.pathStatus === 'dead' || ctx.anchorFresh.state === 'gone')) {
    return {
      state: 'stale',
      reason: 'anchor-dead',
    }
  }

  if (Array.isArray(ctx.scopeKeys) && ctx.scopeKeys.length > 0 && !scopeIntersects(entry, ctx.scopeKeys)) {
    return {
      state: 'stale',
      reason: 'out-of-scope',
    }
  }

  return { state: 'valid', reason: 'active' }
}
