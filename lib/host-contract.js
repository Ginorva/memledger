// host-contract.js — Live host capability probe & version-range verifier (#2).
//
// Upgrades compatibility checks from bare `engines.dsh` strings to explicit
// interface probes + negative assertions across required and optional DSH services.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { supportsHostGuidance } from './guidance.js'
import { readOptionalContextProp } from './context-safe.js'

const PKG_PATH = join(dirname(dirname(fileURLToPath(import.meta.url))), 'package.json')

function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim())
  if (m === null) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] === undefined ? [] : m[4].split('.') }
}

function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (+x !== +y) return +x < +y ? -1 : 1
      continue
    }
    if (xn) return -1
    if (yn) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function caretUpperBound(lower) {
  if (lower.major > 0) return { major: lower.major + 1, minor: 0, patch: 0, pre: [] }
  if (lower.minor > 0) return { major: 0, minor: lower.minor + 1, patch: 0, pre: [] }
  return { major: 0, minor: 0, patch: lower.patch + 1, pre: [] }
}

function checkOp(v, op, bound) {
  const cmp = compareVersions(v, bound)
  if (op === '>=') return cmp >= 0
  if (op === '<=') return cmp <= 0
  if (op === '>') return cmp > 0
  if (op === '<') return cmp < 0
  return cmp === 0
}

function satisfiesBranch(version, branch) {
  const v = parseVersion(version)
  if (v === null) return false
  const cleaned = branch.trim()
  if (!cleaned) return false
  if (cleaned.startsWith('^')) {
    const lower = parseVersion(cleaned.slice(1))
    if (lower === null) return false
    if (v.pre.length > 0) {
      if (lower.pre.length === 0) return false
      if (v.major !== lower.major || v.minor !== lower.minor || v.patch !== lower.patch) return false
      return compareVersions(v, lower) >= 0
    }
    return compareVersions(v, lower) >= 0 && compareVersions(v, caretUpperBound(lower)) < 0
  }
  const comps = cleaned.split(/\s+/).filter(Boolean).map((token) => {
    const m = /^(>=|<=|>|<|=|\^)?(.+)$/.exec(token.trim())
    if (!m) return null
    const ver = parseVersion(m[2])
    return ver ? { op: m[1] || '=', ver } : null
  })
  if (comps.some((c) => c === null)) return false
  if (v.pre.length > 0) {
    const hasMatch = comps.some(
      ({ ver }) => ver.pre.length > 0 && ver.major === v.major && ver.minor === v.minor && ver.patch === v.patch,
    )
    if (!hasMatch) return false
  }
  return comps.every(({ op, ver }) => checkOp(v, op, ver))
}

/**
 * Check whether `version` satisfies an `engines.dsh`-style semver range (`^`, `>=`, `<`, `||`).
 */
export function satisfiesDshRange(version, range) {
  if (typeof range !== 'string' || !range.trim()) return false
  return range.split('||').some((branch) => satisfiesBranch(version, branch))
}

export function declaredDshRange() {
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf-8'))
    return typeof pkg?.engines?.dsh === 'string' ? pkg.engines.dsh : ''
  } catch {
    return ''
  }
}

function safeGet(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name, false)
  } catch {
    return undefined
  }
}

/**
 * Probe the running host `ctx` for required and optional MemLedger interfaces.
 */
export function probeHostContract(ctx) {
  const tools = safeGet(ctx, 'tools')
  const webServer = safeGet(ctx, 'webServer')
  const sessions = safeGet(ctx, 'sessions')
  const sessionQuery = safeGet(ctx, 'sessionQuery')

  const capabilities = {
    toolsRegister: Boolean(tools && typeof tools.register === 'function'),
    effect: Boolean(ctx && typeof ctx.effect === 'function'),
    events: Boolean(ctx && typeof ctx.on === 'function'),
    webServerRegister: Boolean(webServer && typeof webServer.register === 'function'),
    sessionsGet: Boolean(sessions && typeof sessions.get === 'function'),
    sessionQueryRead: Boolean(sessionQuery && typeof sessionQuery.readSession === 'function'),
    guidance: supportsHostGuidance(ctx),
  }

  const missingRequired = []
  if (!capabilities.toolsRegister) missingRequired.push('tools.register')

  const degraded = []
  if (!capabilities.effect) degraded.push('ctx.effect')
  if (!capabilities.events) degraded.push('ctx.on')
  if (!capabilities.webServerRegister) degraded.push('webServer.register')
  if (!capabilities.sessionsGet) degraded.push('sessions.get')
  if (!capabilities.sessionQueryRead) degraded.push('sessionQuery.readSession')
  if (!capabilities.guidance) degraded.push('tool.guidance')

  const rawVersion = readOptionalContextProp(ctx, 'dshVersion', '')
  const dshVersion = typeof rawVersion === 'string' ? rawVersion : ''
  const range = declaredDshRange()
  const versionCompatible = dshVersion ? satisfiesDshRange(dshVersion, range) : null

  return {
    ok: missingRequired.length === 0,
    dshVersion,
    declaredRange: range,
    versionCompatible,
    capabilities,
    missingRequired,
    degraded,
  }
}
