// Regression guard for `engines.dsh` — the field that decides whether a device
// can install this plugin at all.
//
// CL-20261125-01 shipped 0.1.0 with `"dsh": "^0.2.3-alpha.2"`, copied from the
// release machine's running build. Every device still on 0.2.2-rc.5 was then
// refused with `incompatible-version` — including the machines that had run the
// very same code for the previous month. The pin was a release artifact, not an
// API dependency: lib/ imports no `@deepseek-ai/*` package and the host half
// only injects the long-stable `tools` service.
//
// So the contract this file freezes is narrow and deliberate:
//   * every 0.2.x and 0.3.0 preview/release build we target is accepted, and
//   * 0.4.x alpha/release builds are supported, while >= 0.5.0 or below 0.2.2-rc.5 is not claimed.
//
// The matcher below is a hand-rolled subset of node-semver (`^` and `>=`/`<`
// comparators joined by `||`) so the test needs no dependency. It reproduces
// the rule that caused the break: a prerelease version only satisfies a branch
// when a comparator in that branch with the same [major, minor, patch] tuple
// also carries a prerelease — which is why `^0.2.2-rc.5` alone would have
// rejected 0.2.3-alpha.2, and why 0.3.0-rc.1 / 0.4.0-alpha.1 require explicit
// prerelease branches (`>=0.3.0-alpha.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`).

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const declared = pkg.engines?.dsh

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim())
  if (m === null) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] === undefined ? [] : m[4].split('.') }
}

function compare(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1 // a stable release outranks its prereleases
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      if (+x !== +y) return +x < +y ? -1 : 1
      continue
    }
    if (xNumeric) return -1
    if (yNumeric) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function caretUpperBound(lower) {
  if (lower.major > 0) return { major: lower.major + 1, minor: 0, patch: 0, pre: [] }
  if (lower.minor > 0) return { major: 0, minor: lower.minor + 1, patch: 0, pre: [] }
  return { major: 0, minor: 0, patch: lower.patch + 1, pre: [] }
}

function satisfiesCaret(version, lowerText) {
  const v = parseVersion(version)
  const lower = parseVersion(lowerText)
  if (v === null) return false // an unparseable version satisfies nothing
  if (lower === null) throw new Error('cannot parse range bound ' + JSON.stringify(lowerText))
  if (v.pre.length > 0) {
    // node-semver: prereleases only take part when the comparator's tuple matches.
    if (lower.pre.length === 0) return false
    if (v.major !== lower.major || v.minor !== lower.minor || v.patch !== lower.patch) return false
    return compare(v, lower) >= 0
  }
  return compare(v, lower) >= 0 && compare(v, caretUpperBound(lower)) < 0
}

function parseComparator(token) {
  const m = /^(>=|<=|>|<|=|\^)?(.+)$/.exec(token.trim())
  if (!m) throw new Error('cannot parse comparator ' + JSON.stringify(token))
  const op = m[1] || '='
  const ver = parseVersion(m[2])
  if (ver === null) throw new Error('cannot parse range bound ' + JSON.stringify(token))
  return { op, ver }
}

function checkOp(v, op, bound) {
  const cmp = compare(v, bound)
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
    return satisfiesCaret(version, cleaned.slice(1))
  }
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  const comps = tokens.map(parseComparator)
  if (v.pre.length > 0) {
    const hasMatchingPreTuple = comps.some(
      ({ ver }) => ver.pre.length > 0 && ver.major === v.major && ver.minor === v.minor && ver.patch === v.patch,
    )
    if (!hasMatchingPreTuple) return false
  }
  return comps.every(({ op, ver }) => checkOp(v, op, ver))
}

function satisfies(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return false
  return range.split('||').some((branch) => satisfiesBranch(version, branch))
}

console.log('engines.dsh is declared:')
check('engines.dsh is a non-empty string', typeof declared === 'string' && declared.trim() !== '', JSON.stringify(declared))
check('range is parseable', satisfies('0.2.3-alpha.2', declared))

console.log('builds we have actually run on or target are accepted:')
check('0.2.2-rc.5 (the devices that broke)', satisfies('0.2.2-rc.5', declared))
check('0.2.3-alpha.2 (release machine)', satisfies('0.2.3-alpha.2', declared))
check('0.2.2 stable', satisfies('0.2.2', declared))
check('0.2.9 stable', satisfies('0.2.9', declared))
check('0.3.0-alpha.1 (0.3.0 preview line)', satisfies('0.3.0-alpha.1', declared))
check('0.3.0-rc.1 (DSH 0.3.0 release candidate)', satisfies('0.3.0-rc.1', declared))
check('0.3.0-rc.2 (DSH 0.3.0 rc.2)', satisfies('0.3.0-rc.2', declared))
check('0.3.0-rc.3 (DSH 0.3.0 rc.3)', satisfies('0.3.0-rc.3', declared))
check('0.3.0-rc.4 (DSH 0.3.0 rc.4)', satisfies('0.3.0-rc.4', declared))
check('0.3.0 stable', satisfies('0.3.0', declared))
check('0.4.0-alpha.1 (DSH 0.4.0 alpha)', satisfies('0.4.0-alpha.1', declared))
check('0.4.0-rc.1 (DSH 0.4.0 rc.1)', satisfies('0.4.0-rc.1', declared))
check('0.4.0 stable', satisfies('0.4.0', declared))

console.log('nothing >= 0.5.0 or unanchored prerelease is claimed:')
check('0.5.0-rc.1 is refused', satisfies('0.5.0-rc.1', declared) === false)
check('0.5.0 is refused', satisfies('0.5.0', declared) === false)
check('0.2.4-alpha.1 is not silently claimed', satisfies('0.2.4-alpha.1', declared) === false)
check('0.1.9 is refused', satisfies('0.1.9', declared) === false)
check('an older build than the supported floor is refused', satisfies('0.2.2-rc.1', declared) === false)
check('rc.4 sits below the declared floor too', satisfies('0.2.2-rc.4', declared) === false)
check('garbage version is refused', satisfies('not-a-version', declared) === false)

console.log('the 0.1.0 pin is what broke 0.2.2-rc.5 devices:')
check('the old ^0.2.3-alpha.2 range rejects 0.2.2-rc.5', satisfies('0.2.2-rc.5', '^0.2.3-alpha.2') === false)
check('a bare ^0.2.2-rc.5 range would reject the release machine', satisfies('0.2.3-alpha.2', '^0.2.2-rc.5') === false)

console.log(failures === 0 ? '\nengines-range-smoke: all checks passed' : `\nengines-range-smoke: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
