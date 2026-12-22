// path-case.js — Filesystem case-sensitivity identity helpers.
//
// Storage/display/hash canonical paths (`normalizePath`) MUST stay untouched so
// frozen hashes and `approvedSha256` never drift. Use `pathKey` / `caseFoldPath`
// strictly for identity comparisons (`samePath`, `pathInScope`, dedup checks).

export function isCaseInsensitiveFs(override) {
  if (typeof override === 'boolean') return override
  if (process.env.MEMLEDGER_CASE_SENSITIVE_FS === '1') return false
  return process.platform === 'win32'
}

export const CASE_INSENSITIVE_FS = isCaseInsensitiveFs()

/**
 * Normalize slash/prefix/trailing-slash syntax without altering letter case.
 */
function rawNormalize(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .trim()
}

/**
 * Fold letter case for comparison on case-insensitive filesystems only.
 */
export function caseFoldPath(value, opts = {}) {
  const s = String(value ?? '')
  return isCaseInsensitiveFs(opts?.caseInsensitive) ? s.toLowerCase() : s
}

/**
 * Canonical comparison key for a file path (preserves `normalizePath` itself intact).
 */
export function pathKey(value, opts = {}) {
  return caseFoldPath(rawNormalize(value), opts)
}

/**
 * Short diagnostic descriptor for tools such as `ledger_map`.
 */
export function platformNote(opts = {}) {
  return isCaseInsensitiveFs(opts?.caseInsensitive)
    ? 'case-insensitive (win32)'
    : 'case-sensitive (posix)'
}
