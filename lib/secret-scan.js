// secret-scan.js — Read-only retrospective secret scanner & export neutralizer (12-12 #2).
//
// Scans existing stored ledger entries without modifying `docs/变更台账.md`
// (preserving existing `approvedSha256` hashes) and NEVER echoes raw secret text
// in findings — only `{ entryId, field, category, line }`.

const SCAN_RULES = [
  { category: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { category: 'bearer', re: /Authorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi },
  { category: 'openai', re: /\bsk-[A-Za-z0-9_\-]{12,}\b/g },
  { category: 'github', re: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { category: 'gitlab', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g },
  { category: 'npm', re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { category: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { category: 'aliyun', re: /\bLTAI[0-9A-Za-z]{12,24}\b/g },
  { category: 'tencent', re: /\bAKID[0-9A-Za-z]{20,40}\b/g },
  { category: 'google', re: /\bAIza[0-9A-Za-z_-]{32,48}\b/g },
  { category: 'slack', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { category: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { category: 'url_password', re: /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]*:([^@\s<]+)@/g },
  { category: 'api_key_assign', re: /\b(?:api[_-]?key|access[_-]?key|secret|password|passwd|pwd|token)\s*[:=]\s*["']?(?!<REDACTED:|«redacted:)([^\s"',;«<]{4,})["']?/gi },
]

const PRIVATE_NET_SCAN_RULES = [
  { category: 'unc_path', re: /\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9_$.-]+(?:\\[^\s"'<>|]+)*/g },
  { category: 'private_ip', re: /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?:\/\d{1,2})?\b/g },
  { category: 'internal_host', re: /\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:internal|corp|lan|localdomain|intra|intranet|oa)\b/gi },
]

const SCAN_TEXT_FIELDS = ['title', 'background', 'change', 'why', 'tradeoff', 'precondition', 'probe']

function lineOffsetAt(text, offset) {
  let line = 0
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1
  }
  return line
}

/**
 * Detect potential secrets in `text`.
 * Returns `[{ category, offset, line }]` — NEVER returns the matched secret substring.
 */
export function detectSecrets(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return []
  const findings = []
  const seenOffsets = new Set()
  const rules = options?.includePrivateNet === true
    ? [...SCAN_RULES, ...PRIVATE_NET_SCAN_RULES]
    : SCAN_RULES

  for (const rule of rules) {
    rule.re.lastIndex = 0
    let match
    while ((match = rule.re.exec(text)) !== null) {
      const offset = match.index
      const rawMatch = match[0]
      // Skip already-redacted placeholders
      if (rawMatch.includes('<REDACTED:') || rawMatch.includes('«redacted:')) continue
      if (seenOffsets.has(offset)) continue
      seenOffsets.add(offset)
      findings.push({
        category: rule.category,
        offset,
        line: lineOffsetAt(text, offset) + 1,
      })
    }
  }
  findings.sort((a, b) => a.offset - b.offset)
  return findings
}

/**
 * Scan prose fields of a single ledger entry.
 * Controlled fields (`id`, `date`, `commit`, `anchor`) are excluded.
 */
export function scanEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object') return []
  const entryId = String(entry.id || '')
  const baseLine = Number.isFinite(entry.lineNo) && entry.lineNo > 0 ? entry.lineNo : 1
  const out = []

  for (const field of SCAN_TEXT_FIELDS) {
    const val = entry[field]
    if (typeof val !== 'string' || val.length === 0) continue
    for (const hit of detectSecrets(val, options)) {
      out.push({
        entryId,
        field,
        category: hit.category,
        line: baseLine + hit.line - 1,
      })
    }
  }

  if (Array.isArray(entry.signals)) {
    entry.signals.forEach((sig, idx) => {
      if (typeof sig !== 'string' || sig.length === 0) return
      for (const hit of detectSecrets(sig, options)) {
        out.push({
          entryId,
          field: `signals[${idx}]`,
          category: hit.category,
          line: baseLine,
        })
      }
    })
  }

  return out
}

/**
 * Scan multiple ledger entries with a findings cap.
 * Always reports `squeezedOut > 0` when `truncated` is true (macro-memory 0.59.10).
 */
export function scanEntries(entries = [], options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 50
  const allFindings = []
  let scannedFields = 0

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    for (const field of SCAN_TEXT_FIELDS) {
      if (typeof entry[field] === 'string' && entry[field].length > 0) scannedFields += 1
    }
    if (Array.isArray(entry.signals) && entry.signals.length > 0) {
      scannedFields += entry.signals.length
    }
    allFindings.push(...scanEntry(entry, options))
  }

  const truncated = allFindings.length > limit
  const findings = truncated ? allFindings.slice(0, limit) : allFindings
  const squeezedOut = truncated ? allFindings.length - findings.length : 0

  return {
    scanned: entries.length,
    scannedFields,
    totalMatches: allFindings.length,
    findings,
    truncated,
    squeezedOut,
    findingsLimit: limit,
  }
}

/**
 * Neutralize secrets in derived export artifacts (`«redacted:<category>»`)
 * without touching the primary ledger file.
 */
export function redactForExport(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return String(text ?? '')
  let out = text
  const rules = options?.includePrivateNet === true
    ? [...SCAN_RULES, ...PRIVATE_NET_SCAN_RULES]
    : SCAN_RULES
  for (const rule of rules) {
    rule.re.lastIndex = 0
    if (rule.category === 'url_password') {
      out = out.replace(rule.re, (m, _pass) => {
        if (m.includes('«redacted:')) return m
        const colonIdx = m.indexOf(':', m.indexOf('://') + 3)
        return `${m.slice(0, colonIdx + 1)}«redacted:${rule.category}»@`
      })
    } else if (rule.category === 'api_key_assign') {
      out = out.replace(rule.re, (m, secretVal) => {
        if (m.includes('«redacted:') || m.includes('<REDACTED:')) return m
        const sepIdx = m.search(/[:=]/)
        return `${m.slice(0, sepIdx + 1)} «redacted:${rule.category}»`
      })
    } else {
      out = out.replace(rule.re, (m) => {
        if (m.includes('«redacted:') || m.includes('<REDACTED:')) return m
        return `«redacted:${rule.category}»`
      })
    }
  }
  return out
}
