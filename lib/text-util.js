// text-util.js — Unicode code-point counting and surrogate-safe truncation.
//
// `str.slice(0, n)` operates on UTF-16 code units and can bisect surrogate pairs
// (e.g. emoji), producing lone `\ud83d` surrogates in tool receipts and audit logs.

/**
 * Count Unicode code points (not UTF-16 code units).
 */
export function charCount(value) {
  const s = String(value ?? '')
  let n = 0
  for (const _cp of s) n += 1
  return n
}

/**
 * Truncate `value` to at most `maxCodePoints` code points without splitting
 * surrogate pairs. Appends `suffix` only when truncation occurred.
 */
export function clipCounted(value, maxCodePoints, suffix = '') {
  const s = String(value ?? '')
  const limit = Number.isFinite(maxCodePoints) ? Math.max(0, Math.floor(maxCodePoints)) : 0
  if (limit === 0) return suffix
  const cps = Array.from(s)
  if (cps.length <= limit) return s
  return cps.slice(0, limit).join('') + suffix
}

/**
 * Truncate to `keepCodePoints` + `suffix` when total code points exceed `triggerLen`.
 * Matches existing patterns like `s.length > 30 ? s.slice(0, 28) + '…' : s`
 * while staying safe on surrogate pairs.
 */
export function cutHead(value, maxCodePoints, suffix = '…', triggerLen = maxCodePoints) {
  const s = String(value ?? '')
  const cps = Array.from(s)
  const trigger = Number.isFinite(triggerLen) ? triggerLen : maxCodePoints
  if (cps.length <= trigger) return s
  const keep = Number.isFinite(maxCodePoints) ? Math.max(0, Math.floor(maxCodePoints)) : 0
  return cps.slice(0, keep).join('') + suffix
}
