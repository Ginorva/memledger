// json-util.js — Lossless JSON sanitization gate for tool outputs.
//
// Host session event logs reject tool outputs that cannot round-trip cleanly as
// lossless JSON (e.g. `undefined` fields, `NaN`, `Infinity`, `BigInt`, circular
// references, raw `Date`/`Map`/`Set`). A single `undefined` property can fail an
// entire tool turn silently on the host side.

function sanitizeNode(value, seen, stats) {
  if (value === null) return null
  const kind = typeof value
  if (kind === 'undefined') {
    stats.sanitized += 1
    return undefined
  }
  if (kind === 'boolean' || kind === 'string') return value
  if (kind === 'number') {
    if (Number.isFinite(value)) return value
    stats.sanitized += 1
    return null
  }
  if (kind === 'bigint') {
    stats.sanitized += 1
    return value.toString()
  }
  if (kind === 'function' || kind === 'symbol') {
    stats.sanitized += 1
    return undefined
  }

  if (value instanceof Date) {
    stats.sanitized += 1
    return Number.isFinite(value.getTime()) ? value.toISOString() : null
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      stats.sanitized += 1
      return null
    }
    seen.add(value)
    try {
      if (value instanceof Map) {
        stats.sanitized += 1
        return Array.from(value.entries(), ([k, v]) => {
          const sk = sanitizeNode(k, seen, stats)
          const sv = sanitizeNode(v, seen, stats)
          return [sk === undefined ? null : sk, sv === undefined ? null : sv]
        })
      }
      if (value instanceof Set) {
        stats.sanitized += 1
        return Array.from(value.values(), (v) => {
          const sv = sanitizeNode(v, seen, stats)
          return sv === undefined ? null : sv
        })
      }
      if (Array.isArray(value)) {
        return value.map((item) => {
          const next = sanitizeNode(item, seen, stats)
          return next === undefined ? null : next
        })
      }
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        const next = sanitizeNode(v, seen, stats)
        if (next !== undefined) {
          out[k] = next
        }
      }
      return out
    } finally {
      seen.delete(value)
    }
  }

  stats.sanitized += 1
  return null
}

/**
 * Convert an arbitrary JS value into a lossless JSON-safe structure:
 *   - removes `undefined` / `function` / `symbol` object keys
 *   - replaces `NaN` / `Infinity` / `-Infinity` / circular refs with `null`
 *   - converts `Date` -> ISO string, `BigInt` -> string, `Map`/`Set` -> Array
 *
 * @param {*} value
 * @param {{ sanitized?: number }} [meta]
 */
export function toLosslessJson(value, meta = null) {
  const stats = { sanitized: 0 }
  const next = sanitizeNode(value, new WeakSet(), stats)
  if (meta && typeof meta === 'object') {
    meta.sanitized = stats.sanitized
  }
  return next === undefined ? null : next
}

/**
 * Count how many unsafe / non-lossless fields exist in a value.
 */
export function countUnsafeJsonFields(value) {
  const meta = { sanitized: 0 }
  toLosslessJson(value, meta)
  return meta.sanitized
}
