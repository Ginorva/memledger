// encoding.js — Read-side encoding versioning & normalization layer.
//
// Append-only ledgers cannot rewrite historical rows in place. When date
// semantics shift from UTC day (`v1-utc-day`) to local calendar day (`v2-local-day`),
// callers can inspect encoding versions and apply a pure read-side policy
// without mutating disk files or invalidating frozen hashes / `approvedSha256`.

import { localDayOf } from './time-util.js'

export const ENCODING_V1 = 'v1-utc-day'
export const ENCODING_V2 = 'v2-local-day'
export const VALID_READ_POLICIES = new Set(['include-warn', 'hide-old', 'raw'])

/**
 * Determine the encoding version of a ledger entry without writing disk.
 */
export function encodingOf(entry) {
  if (entry && entry.encoding === ENCODING_V2) return ENCODING_V2
  return ENCODING_V1
}

/**
 * Project an entry into a read-side normalized view without mutating the source
 * entry or any persisted/hashed fields.
 */
export function normalizeForRead(entry, _ctx = {}) {
  if (!entry || typeof entry !== 'object') return entry
  const enc = encodingOf(entry)
  if (enc === ENCODING_V2) {
    return {
      ...entry,
      _readEncoding: ENCODING_V2,
      _normalizedDay: entry.date || '',
    }
  }
  let normalizedDay = entry.date || ''
  // If an ISO timestamp exists alongside a legacy date-only field, derive the
  // local calendar day purely for read-side display.
  if (typeof entry.occurredAt === 'string' && entry.occurredAt.includes('T')) {
    const derived = localDayOf(entry.occurredAt)
    if (derived) normalizedDay = derived
  }
  return {
    ...entry,
    _readEncoding: ENCODING_V1,
    _normalizedDay: normalizedDay,
    _encodingNote: 'legacy v1-utc-day (read-side projected)',
  }
}

/**
 * Return entries encoded under legacy semantics (read-only audit helper).
 */
export function oldEncodingEntries(entries = []) {
  return (Array.isArray(entries) ? entries : []).filter((e) => encodingOf(e) !== ENCODING_V2)
}

/**
 * Apply read policy to a list of entries without mutating disk.
 * - `include-warn` (default for backward compatibility): keep all, attach read-side projection & count
 * - `hide-old`: omit legacy `v1-utc-day` entries from the returned list
 * - `raw`: return unchanged without projection
 */
export function applyReadPolicy(entries = [], policy = 'include-warn') {
  const effectivePolicy = VALID_READ_POLICIES.has(policy) ? policy : 'include-warn'
  const list = Array.isArray(entries) ? entries : []
  const oldCount = list.reduce((acc, e) => acc + (encodingOf(e) !== ENCODING_V2 ? 1 : 0), 0)
  if (effectivePolicy === 'raw') {
    return { entries: list, policy: effectivePolicy, oldEncodingCount: oldCount, hiddenCount: 0 }
  }
  if (effectivePolicy === 'hide-old') {
    const kept = list.filter((e) => encodingOf(e) === ENCODING_V2).map((e) => normalizeForRead(e))
    return {
      entries: kept,
      policy: effectivePolicy,
      oldEncodingCount: oldCount,
      hiddenCount: list.length - kept.length,
    }
  }
  return {
    entries: list.map((e) => normalizeForRead(e)),
    policy: effectivePolicy,
    oldEncodingCount: oldCount,
    hiddenCount: 0,
  }
}
