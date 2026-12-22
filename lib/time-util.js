// time-util.js — Local calendar day helpers and consistent date comparisons.
//
// Replaces scattered `new Date().toISOString().slice(0, 10)` (UTC day) and
// `Date.parse('YYYY-MM-DD')` (UTC midnight) so "today" and day-only expirations
// follow the user's local calendar day.

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function pad2(n) {
  return String(n).padStart(2, '0')
}

function toDate(input) {
  if (input instanceof Date) return input
  if (typeof input === 'number') return new Date(input)
  if (typeof input === 'string' && input.trim()) {
    const day = parseDay(input)
    if (day) return day
    const parsed = Date.parse(input.trim())
    return Number.isFinite(parsed) ? new Date(parsed) : new Date(NaN)
  }
  return new Date()
}

/**
 * Return `YYYY-MM-DD` in the local calendar timezone.
 */
export function localDayOf(input = new Date()) {
  const d = toDate(input)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * Return `YYYY-MM-DD HH:mm` in the local timezone (for human-readable reports).
 */
export function localDateTimeOf(input = new Date()) {
  const d = toDate(input)
  if (!Number.isFinite(d.getTime())) return ''
  return `${localDayOf(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Parse a day-only `YYYY-MM-DD` string as local midnight (00:00:00.000).
 * Returns `null` if `str` is not a valid calendar day-only string.
 */
export function parseDay(str) {
  const s = String(str ?? '').trim()
  const m = DAY_RE.exec(s)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const d = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null
  }
  return d
}

/**
 * Parse a day-only `YYYY-MM-DD` string as end of that local calendar day
 * (23:59:59.999). Full ISO timestamps keep exact instant semantics.
 * Returns `NaN` on invalid input.
 */
export function endOfLocalDay(str) {
  const s = String(str ?? '').trim()
  if (!s) return NaN
  const day = parseDay(s)
  if (day) {
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 999).getTime()
  }
  if (DAY_RE.test(s)) return NaN
  return Date.parse(s)
}

/**
 * Compare two date/timestamp strings chronologically (day-only strings resolved
 * in local calendar time; invalid/empty values sort before valid ones).
 */
export function compareDay(a, b) {
  const sa = String(a ?? '').trim()
  const sb = String(b ?? '').trim()
  if (!sa && !sb) return 0
  if (!sa) return -1
  if (!sb) return 1

  const da = parseDay(sa)
  const db = parseDay(sb)
  if (da && db) {
    return da.getTime() - db.getTime()
  }
  const ta = da ? da.getTime() : Date.parse(sa)
  const tb = db ? db.getTime() : Date.parse(sb)
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    // When comparing full timestamps by day, use localDayOf if both resolve cleanly
    // only if timestamps differ by more than 0; keep exact ordering on ties/sub-day.
    const dayA = localDayOf(new Date(ta))
    const dayB = localDayOf(new Date(tb))
    if (dayA !== dayB) return dayA.localeCompare(dayB)
    return ta - tb
  }
  return sa.localeCompare(sb)
}

/**
 * Whole local calendar days elapsed from `dayStr` to `now` (0 if same day,
 * positive if `dayStr` is in the past, negative if in the future).
 */
export function daysSinceDay(dayStr, now = new Date()) {
  const start = parseDay(dayStr) || toDate(dayStr)
  const end = parseDay(localDayOf(now))
  if (!start || !end || !Number.isFinite(start.getTime())) return NaN
  const startMid = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, 0, 0)
  return Math.round((end.getTime() - startMid.getTime()) / 86400000)
}
