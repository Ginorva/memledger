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
    kind: 'aliyun-key',
    re: /\bLTAI[0-9A-Za-z]{12,24}\b/g,
    replace: '<REDACTED:aliyun-key>',
  },
  {
    kind: 'tencent-key',
    re: /\bAKID[0-9A-Za-z]{20,40}\b/g,
    replace: '<REDACTED:tencent-key>',
  },
  {
    kind: 'npm-token',
    re: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: '<REDACTED:npm-token>',
  },
  {
    kind: 'google-key',
    re: /\bAIza[0-9A-Za-z_-]{32,48}\b/g,
    replace: '<REDACTED:google-key>',
  },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '<REDACTED:jwt>',
  },
  {
    kind: 'key',
    re: /\b(?:sk-[A-Za-z0-9_\-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_\-]{10,}|glpat-[A-Za-z0-9_\-]{12,}|xox[baprs]-[A-Za-z0-9_\-]{10,})\b/g,
    replace: '<REDACTED:key>',
  },
  {
    kind: 'secret',
    re: /([?&](?:access_)?(?:token|api[_-]?key|secret|password|passwd|pwd)=)([^&\s#"']+)/gi,
    replace: (_m, prefix, val) => (val.startsWith('<REDACTED:') ? _m : `${prefix}<REDACTED:secret>`),
  },
  {
    kind: 'secret',
    re: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]*:)([^@\s]+)(@)/g,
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

const PRIVATE_IP_RE = /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?:\/\d{1,2})?\b/g
const INTERNAL_HOST_RE = /\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:internal|corp|lan|localdomain|intra|intranet|oa)\b/gi
const UNC_PATH_RE = /\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9_$.-]+(?:\\[^\s"'<>|]+)*/g

/**
 * Optionally redact RFC1918 / CGNAT private IPs, internal hostnames, and Windows
 * UNC intranet shares (preserving localhost/127.0.0.1).
 */
export function redactPrivateNetwork(text) {
  if (typeof text !== 'string' || text.length === 0) return String(text ?? '')
  return text
    .replace(UNC_PATH_RE, '<REDACTED:unc-path>')
    .replace(PRIVATE_IP_RE, '<REDACTED:private-ip>')
    .replace(INTERNAL_HOST_RE, '<REDACTED:internal-host>')
}

/**
 * Redact recognized credentials/tokens from `text` in-place, preserving non-secret text verbatim.
 */
export function redactSecrets(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return String(text ?? '')
  let out = text
  for (const rule of SECRET_PATTERNS) {
    rule.re.lastIndex = 0
    out = out.replace(rule.re, rule.replace)
  }
  if (options?.redactPrivateNet === true) {
    out = redactPrivateNetwork(out)
  }
  return out
}

/**
 * Return true if `text` contains any unredacted credential pattern.
 */
export function containsSecret(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return false
  return redactSecrets(text, options) !== text
}

/**
 * Recursively redact strings inside arrays and plain objects without mutating the input.
 */
export function redactDeep(value, options = {}) {
  if (typeof value === 'string') return redactSecrets(value, options)
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, options))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, options)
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
export function redactEntryFields(entry, options = {}) {
  if (!entry || typeof entry !== 'object') return entry
  const next = { ...entry }
  let changed = Boolean(entry.redacted)

  if (Array.isArray(entry.signals)) {
    next.signals = entry.signals.map((sig) => {
      const s = String(sig ?? '')
      const r = redactSecrets(s, options)
      if (r !== s) changed = true
      return r
    })
  }

  for (const field of ENTRY_FREE_TEXT_FIELDS) {
    if (typeof entry[field] === 'string' && entry[field].length > 0) {
      const r = redactSecrets(entry[field], options)
      if (r !== entry[field]) changed = true
      next[field] = r
    }
  }

  if (changed) {
    next.redacted = true
  }
  return next
}
