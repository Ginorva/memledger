// gap-card.js — Bounded suppression-echo gap card (12-11 #2, sage-mem pattern).
//
// Ensures suppression is never silent: surfaces the exact suppressed count and
// one actionable next step within a strict 512-byte budget, deduped by signature.

import { createHash } from 'node:crypto'

export const GAP_CARD_BYTES_CAP = 512

/**
 * Build a compact gap card (<= 512 UTF-8 bytes) describing suppressed items and
 * one concrete action. Returns '' when there is nothing to report or no action.
 */
export function buildGapCard({
  suppressedExpired = 0,
  suppressedConflict = 0,
  missedByBudget = 0,
  bestHint = '',
} = {}) {
  const exp = Number.isFinite(suppressedExpired) && suppressedExpired > 0 ? Math.floor(suppressedExpired) : 0
  const conf = Number.isFinite(suppressedConflict) && suppressedConflict > 0 ? Math.floor(suppressedConflict) : 0
  const missed = Number.isFinite(missedByBudget) && missedByBudget > 0 ? Math.floor(missedByBudget) : 0
  const total = exp + conf + missed
  if (total === 0) return ''

  const action = typeof bestHint === 'string' && bestHint.trim().length > 0
    ? bestHint.trim()
    : (conf > 0 ? '运行 ledger_search includeConflicted=true 核对矛盾' : '运行 ledger_search all=true 查看被折叠条目')
  if (!action) return ''

  const parts = []
  if (conf > 0) parts.push(`${conf} 条矛盾待裁决`)
  if (exp > 0) parts.push(`${exp} 条已失效`)
  if (missed > 0) parts.push(`${missed} 条超预算省略`)

  let card = `> ⚠️ 抑制回显：本轮另有 ${total} 条未注入（${parts.join('、')}）；下一步：${action}`
  while (Buffer.byteLength(card, 'utf-8') > GAP_CARD_BYTES_CAP && card.length > 12) {
    card = card.slice(0, card.length - 4) + '…'
  }
  return card
}

/**
 * Deterministic content signature for session-level deduplication.
 */
export function gapCardSignature(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  return createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16)
}
