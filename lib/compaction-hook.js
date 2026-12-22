// compaction-hook.js — Post-compaction ledger re-anchoring & live-lock guard (#13).
//
// Keeps long sessions anchored after context compaction without dumping full
// ledgers or allowing repeated identical re-reads to spin in a live-lock loop.

import { LedgerManager, reconcilePending } from './ledger-manager.js'
import { listRequirements } from './requirements.js'
import { VETO_STATUSES } from './schema.js'
import { clipCounted, cutHead } from './text-util.js'

const DEFAULT_MAX_CHARS = 1000
const DEFAULT_MAX_READS = 3
const DEFAULT_WINDOW_MS = 60_000

/**
 * Create a bounded repeated-read detector (live-lock guard) for post-compaction recovery.
 */
export function createLivelockGuard(options = {}) {
  const maxReads = Number.isFinite(options.maxReads) && options.maxReads > 0
    ? Math.floor(options.maxReads)
    : DEFAULT_MAX_READS
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? Math.floor(options.windowMs)
    : DEFAULT_WINDOW_MS
  const buckets = new Map()

  return {
    check(key, nowMs = Date.now()) {
      const k = String(key ?? '').trim()
      if (!k) return { allowed: true, livelock: false, count: 0 }
      const prev = buckets.get(k) || []
      const fresh = prev.filter((ts) => nowMs - ts <= windowMs)
      fresh.push(nowMs)
      buckets.set(k, fresh)
      const livelock = fresh.length > maxReads
      return {
        allowed: !livelock,
        livelock,
        count: fresh.length,
        maxReads,
        key: k,
      }
    },
    reset(key) {
      if (key === undefined) buckets.clear()
      else buckets.delete(String(key))
    },
  }
}

/**
 * Build a compact, budgeted re-anchoring summary to inject after context compaction.
 * Never writes disk; preserves hard budget (`<= maxChars` code points).
 */
export function buildReanchorSummary(root, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 100
    ? Math.floor(options.maxChars)
    : DEFAULT_MAX_CHARS
  const manager = new LedgerManager(root)
  const hasLedger = manager.hasLedger()
  const primary = hasLedger ? manager.readPrimaryEntries() : []
  const vetos = primary.filter((e) => VETO_STATUSES.has(e.status))
  const reqs = listRequirements(root)
  const openReqs = reqs.filter((r) => r.status === '进行中')
  const pending = reconcilePending(root)

  const lines = [
    `[memledger:reanchor] 主台账 ${primary.length} 条 | 搁置/回退红线 ${vetos.length} 条 | 进行中需求 ${openReqs.length} 个 | 待落地回执 ${pending.count} 条`,
  ]
  if (vetos.length > 0) {
    lines.push('红线速览:')
    for (const v of vetos.slice(-3)) {
      lines.push(`- ${v.id}[${v.status}] ${cutHead(v.title, 36, '…', 38)} (${v.anchor || ''})`)
    }
  }
  if (openReqs.length > 0) {
    lines.push(`未结需求: ${openReqs.slice(0, 4).map((r) => r.id).join('、')}`)
  }
  if (pending.count > 0) {
    lines.push(`⚠ 待核回执: ${pending.ids.slice(0, 3).join('、')}`)
  }
  const text = clipCounted(lines.join('\n'), maxChars)
  return {
    ok: true,
    hasLedger,
    counts: {
      entries: primary.length,
      vetos: vetos.length,
      openRequirements: openReqs.length,
      pendingWrites: pending.count,
    },
    text,
  }
}
