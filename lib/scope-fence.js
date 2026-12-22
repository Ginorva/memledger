// scope-fence.js — Kernel-semantic path confinement & loopback request guards (#1, #12, #15).
//
// Rejects naive string-prefix checks (`/repo` matching `/repo-evil`), `..` traversal,
// symlink escapes, null bytes, and non-loopback / DNS-rebinding / cross-site HTTP requests.

import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { caseFoldPath } from './path-case.js'

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'same-site', 'none'])

function realpathSafe(p) {
  if (typeof realpathSync.native === 'function') {
    return realpathSync.native(p)
  }
  return realpathSync(p)
}

/**
 * Resolve `target` to its canonical kernel path even if leaf segments do not exist yet
 * (walks upward to the nearest existing ancestor, resolves it with `realpathSync.native`,
 * and re-attaches missing trailing segments).
 */
export function canonicalRealPath(target) {
  const abs = resolve(String(target ?? ''))
  if (existsSync(abs)) {
    try {
      return realpathSafe(abs)
    } catch {
      return abs
    }
  }
  const missing = []
  let cursor = abs
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    const seg = relative(parent, cursor)
    missing.unshift(seg)
    cursor = parent
  }
  let base = cursor
  if (existsSync(cursor)) {
    try {
      base = realpathSafe(cursor)
    } catch {
      base = cursor
    }
  }
  return missing.length > 0 ? join(base, ...missing) : base
}

/**
 * Check whether `candidate` is inside (or equal to) `allowedRoot` using kernel
 * realpath resolution + `path.relative` segment semantics (never string prefixes).
 */
export function isPathInside(candidate, allowedRoot, opts = {}) {
  if (typeof candidate !== 'string' || typeof allowedRoot !== 'string') return false
  if (!candidate || !allowedRoot) return false
  if (candidate.includes('\0') || allowedRoot.includes('\0')) return false

  const rootReal = canonicalRealPath(allowedRoot)
  const candReal = canonicalRealPath(candidate)

  const r = caseFoldPath(rootReal, opts)
  const c = caseFoldPath(candReal, opts)
  const rel = relative(r, c)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return false
  if (isAbsolute(rel)) return false
  return true
}

/**
 * Verify `candidate` falls inside at least one root in `allowedRoots`.
 * Never echoes whether a denied target exists on disk (prevents existence side-channels).
 */
export function assertPathInRoot(candidate, allowedRoots, opts = {}) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return { ok: false, code: 'SCOPE_VIOLATION', reason: 'empty path' }
  }
  if (candidate.includes('\0')) {
    return { ok: false, code: 'SCOPE_VIOLATION', reason: 'null byte in path' }
  }
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots])
    .filter((r) => typeof r === 'string' && r.trim().length > 0)
  if (roots.length === 0) {
    return { ok: true, resolved: canonicalRealPath(candidate) }
  }
  for (const r of roots) {
    if (isPathInside(candidate, r, opts)) {
      return { ok: true, resolved: canonicalRealPath(candidate) }
    }
  }
  return { ok: false, code: 'SCOPE_VIOLATION', reason: 'path outside allowed scope' }
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader ?? '').trim().toLowerCase()
  if (!raw) return false
  // Strip port safely for IPv6 bracketed form or host:port
  let host = raw
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end === -1) return false
    host = raw.slice(1, end)
  } else {
    const colon = raw.lastIndexOf(':')
    if (colon !== -1 && raw.indexOf(':') === colon) {
      host = raw.slice(0, colon)
    }
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function isLoopbackOrigin(originHeader) {
  const raw = String(originHeader ?? '').trim()
  if (!raw || raw === 'null') return false
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return isLoopbackHostHeader(u.host)
  } catch {
    return false
  }
}

/**
 * Guard read-only local HTTP routes against non-loopback peers, DNS rebinding,
 * cross-site requests, and non-GET/HEAD methods.
 * Mock requests in unit tests that omit socket/headers are permitted cleanly.
 */
export function checkLoopbackRequest(request) {
  if (!request || typeof request !== 'object') {
    return { ok: true }
  }
  const method = typeof request.method === 'string' ? request.method.toUpperCase() : ''
  if (method && method !== 'GET' && method !== 'HEAD') {
    return { ok: false, status: 405, reason: 'method not allowed (read-only route)' }
  }
  const remote = request.socket?.remoteAddress
  if (typeof remote === 'string' && remote.length > 0 && !LOOPBACK_IPS.has(remote.toLowerCase())) {
    return { ok: false, status: 403, reason: 'non-loopback remote address denied' }
  }
  const headers = request.headers && typeof request.headers === 'object' ? request.headers : null
  if (headers) {
    const host = headers.host ?? headers.Host
    if (typeof host === 'string' && host.length > 0 && !isLoopbackHostHeader(host)) {
      return { ok: false, status: 403, reason: 'non-loopback Host header denied' }
    }
    const fetchSite = headers['sec-fetch-site'] ?? headers['Sec-Fetch-Site']
    if (typeof fetchSite === 'string' && fetchSite.length > 0 && !ALLOWED_FETCH_SITES.has(fetchSite.toLowerCase())) {
      return { ok: false, status: 403, reason: 'cross-site request denied' }
    }
    const origin = headers.origin ?? headers.Origin
    if (typeof origin === 'string' && origin.length > 0 && !isLoopbackOrigin(origin)) {
      return { ok: false, status: 403, reason: 'foreign Origin header denied' }
    }
  }
  return { ok: true }
}
