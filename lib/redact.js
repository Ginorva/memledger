// redact.js — Write-side & echo-side secret redaction (12-07 #1).
//
// Prevents long-lived credentials inside verbatim error `signals` or text fields
// from being written into `docs/变更台账.md` (which lives in a public Git repo).
//
// CRITICAL: Redaction MUST occur BEFORE `canonicalEntryHash()` on write so
// `approvedSha256` content binding never turns `stale` on read.
// `scoreFailureMatch()` normalizes both sides with `redactSecrets()` so
// failure-to-recall keeps matching even when errors contain tokens.

const SECRET_PATTERNS = [
  {
    kind: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '<REDACTED:private-key>',
  },
  {
    kind: 'auth',
    re: /Authorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi,
    replace: 'Authorization: <REDACTED:auth>',
  },
  {
    kind: 'github-token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: '<REDACTED:github-token>',
  },
  {
    kind: 'aws-key',
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: '<REDACTED:aws-key>',
  },
  {
    kind: 'key',
    re: /\b(?:sk|pk|rk|api|key|glpat|xox[baprs])[-_][A-Za-z0-9_\-]{12,}/g,
    replace: '<REDACTED:key>',
  },
  {
    kind: 'secret',
    re: /([?&](?:access_)?(?:token|api[_-]?key|secret|password|passwd|pwd)=)([^&\s#"']+)/gi,
    replace: (_m, prefix, val) => (val.startsWith('<REDACTED:') ? _m : `${prefix}<REDACTED:secret>`),
  },
  {
    kind: 'secret',
    re: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s]+)(@)/g,
    replace: (_m, p1, pass, p3) => (pass.startsWith('<REDACTED:') ? _m : `${p1}<REDACTED:secret>${p3}`),
  },
  {
    kind: 'secret',
    re: /\b(api[_-]?key|access[_-]?key|secret|password|passwd|pwd|token)(\s*[:=]\s*)(["']?)([^\s"',;]+)\3/gi,
    replace: (_m, keyName, sep, quote, val) => {
      if (val.startsWith('<REDACTED:')) return _m
      return `${keyName}${sep}${quote}<REDACTED:secret>${quote}`
    },
  },
]

const ENTRY_FREE_TEXT_FIELDS = ['title', 'why', 'tradeoff', 'verify', 'background', 'change']

/**
 * Redact recognized credentials/tokens from `text` in-place, preserving non-secret text verbatim.
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return String(text ?? '')
  let out = text
  for (const rule of SECRET_PATTERNS) {
    rule.re.lastIndex = 0
    out = out.replace(rule.re, rule.replace)
  }
  return out
}

/**
 * Return true if `text` contains any unredacted credential pattern.
 */
export function containsSecret(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  return redactSecrets(text) !== text
}

/**
 * Recursively redact strings inside arrays and plain objects without mutating the input.
 */
export function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map((item) => redactDeep(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v)
    }
    return out
  }
  return value
}

/**
 * Redact free-text fields (`signals`, `why`, `tradeoff`, `verify`, `background`,
 * `change`, `title`) of an entry before hashing/persistence, without touching
 * controlled metadata fields (`id`, `date`, `type`, `status`, `authority`, etc.).
 */
export function redactEntryFields(entry) {
  if (!entry || typeof entry !== 'object') return entry
  const next = { ...entry }
  let changed = Boolean(entry.redacted)

  if (Array.isArray(entry.signals)) {
    next.signals = entry.signals.map((sig) => {
      const s = String(sig ?? '')
      const r = redactSecrets(s)
      if (r !== s) changed = true
      return r
    })
  }

  for (const field of ENTRY_FREE_TEXT_FIELDS) {
    if (typeof entry[field] === 'string' && entry[field].length > 0) {
      const r = redactSecrets(entry[field])
      if (r !== entry[field]) changed = true
      next[field] = r
    }
  }

  if (changed) {
    next.redacted = true
  }
  return next
}
