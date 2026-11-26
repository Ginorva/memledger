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
//   * every build we have actually run on is accepted, and
//   * nothing beyond 0.2.x is claimed.
//
// The matcher below is a hand-rolled subset of node-semver (only `^` branches
// joined by `||`) so the test needs no dependency. It reproduces the rule that
// caused the break: a prerelease version only satisfies a range when a
// comparator with the same [major, minor, patch] tuple also carries a
// prerelease — which is why `^0.2.2-rc.5` alone would have rejected the release
// machine's 0.2.3-alpha.2, and why the range has to name both tuples.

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

function satisfies(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return false
  return range.split('||').some((branch) => {
    const cleaned = branch.trim()
    if (!cleaned.startsWith('^')) throw new Error('this guard only understands ^ branches, got ' + JSON.stringify(cleaned))
    return satisfiesCaret(version, cleaned.slice(1))
  })
}

console.log('engines.dsh is declared:')
check('engines.dsh is a non-empty string', typeof declared === 'string' && declared.trim() !== '', JSON.stringify(declared))
check('range is parseable', satisfies('0.2.3-alpha.2', declared))

console.log('builds we have actually run on are accepted:')
check('0.2.2-rc.5 (the devices that broke)', satisfies('0.2.2-rc.5', declared))
check('0.2.3-alpha.2 (release machine)', satisfies('0.2.3-alpha.2', declared))
check('0.2.2 stable', satisfies('0.2.2', declared))
check('0.2.9 stable', satisfies('0.2.9', declared))

console.log('nothing beyond 0.2.x is claimed:')
check('0.3.0 is refused', satisfies('0.3.0', declared) === false)
check('0.3.0-alpha.1 is refused', satisfies('0.3.0-alpha.1', declared) === false)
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
