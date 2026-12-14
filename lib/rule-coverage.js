// rule-coverage.js — Action applicability & phased governance for rules (12-11 #1).
//
// Implements arXiv 2612.14628 (Remit) & dsh-procedures 1.8.0:
//   - `appliesWhen` / `notWhen` determine whether a rule governs a target action
//   - `notWhen` is evaluated first (explicit exclusions always win)
//   - `auditCoverage(entries, { legacyCutoff })` separates legacy warnings from
//     post-cutoff errors so existing ledgers can migrate cleanly.

function matchesPattern(pattern, actionText) {
  const p = String(pattern ?? '').trim().toLowerCase()
  const act = String(actionText ?? '').trim().toLowerCase()
  if (!p || !act) return false
  if (p === '*' || p === '**') return true
  if (p.includes('*')) {
    const prefix = p.split('*')[0].replace(/\/+$/, '')
    if (prefix && (act.includes(prefix) || act.startsWith(prefix))) return true
  }
  return act.includes(p)
}

/**
 * Return true if `entry` applies to `action`.
 * Precedence:
 *   1. If any `notWhen` matches -> false
 *   2. If `appliesWhen` is empty -> true (legacy/unconditional)
 *   3. Otherwise at least one `appliesWhen` must match -> true/false
 */
export function appliesTo(entry, action) {
  if (!entry || typeof entry !== 'object') return false
  const act = String(action ?? '').trim()
  const notList = Array.isArray(entry.notWhen) ? entry.notWhen.map((x) => String(x).trim()).filter(Boolean) : []
  if (act && notList.some((pat) => matchesPattern(pat, act))) {
    return false
  }
  const appliesList = Array.isArray(entry.appliesWhen) ? entry.appliesWhen.map((x) => String(x).trim()).filter(Boolean) : []
  if (appliesList.length === 0) return true
  if (!act) return true
  return appliesList.some((pat) => matchesPattern(pat, act))
}

/**
 * Compute rule coverage for an action across entries.
 */
export function coverageOf(entries = [], action = '') {
  const by = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (appliesTo(entry, action)) {
      by.push(entry.id)
    }
  }
  return {
    covered: by.length > 0,
    by,
    uncovered: by.length === 0,
  }
}

/**
 * Lint rule entries for bad coverage shapes:
 *   - `missing-applies-when`: entry claims rule/decision governance without declaring `appliesWhen`
 *   - `dead-applies-when`: declared `appliesWhen` matches none of the provided sample actions
 */
export function lintCoverage(entries = [], sampleActions = []) {
  const issues = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const appliesList = Array.isArray(entry.appliesWhen) ? entry.appliesWhen.filter(Boolean) : []
    if (appliesList.length === 0) {
      issues.push({
        entryId: entry.id,
        code: 'missing-applies-when',
        message: `${entry.id} 未声明 appliesWhen（默认全路径适用，建议补齐适用条件）`,
      })
    } else if (Array.isArray(sampleActions) && sampleActions.length > 0) {
      const anyMatched = sampleActions.some((act) => appliesTo(entry, act))
      if (!anyMatched) {
        issues.push({
          entryId: entry.id,
          code: 'dead-applies-when',
          message: `${entry.id} 的 appliesWhen 未命中任何样本动作`,
        })
      }
    }
  }
  return { ok: issues.length === 0, issues }
}

/**
 * Phased enforcement (dsh-procedures 1.8.0 pattern):
 *   - Entries dated on or before `legacyCutoff` missing `appliesWhen` -> `warnings`
 *   - Entries dated strictly after `legacyCutoff` missing `appliesWhen` -> `errors`
 */
export function auditCoverage(entries = [], options = {}) {
  const legacyCutoff = typeof options.legacyCutoff === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.legacyCutoff)
    ? options.legacyCutoff
    : '2026-12-31'
  const errors = []
  const warnings = []

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const appliesList = Array.isArray(entry.appliesWhen) ? entry.appliesWhen.filter(Boolean) : []
    if (appliesList.length > 0) continue
    const dateStr = String(entry.date || '').trim()
    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) && dateStr > legacyCutoff) {
      errors.push({
        entryId: entry.id,
        date: dateStr,
        severity: 'error',
        message: `${entry.id} (${dateStr} > ${legacyCutoff}) 缺少 appliesWhen 适用条件`,
      })
    } else {
      warnings.push({
        entryId: entry.id,
        date: dateStr,
        severity: 'warning',
        message: `${entry.id} (${dateStr || 'unknown'} <= ${legacyCutoff}) 缺少 appliesWhen（宽限期告警）`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    legacyCutoff,
    errors,
    warnings,
  }
}
