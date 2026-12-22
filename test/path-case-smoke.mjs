// path-case-smoke.mjs — B1 verification for #19 (Windows case-insensitive path identity).

import assert from 'node:assert/strict'
import { normalizePath, pathInScope, pathKey, samePath } from '../lib/anchors.js'
import { caseFoldPath, isCaseInsensitiveFs, platformNote } from '../lib/path-case.js'
import { canonicalEntryHash } from '../lib/entry-hash.js'
import { hashCases } from '../lib/suite.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

check('normalizePath preserves original letter case byte-for-byte', () => {
  assert.equal(normalizePath('C:\\Repos\\App\\lib\\Foo.js'), 'C:/Repos/App/lib/Foo.js')
  assert.equal(normalizePath('./Lib/Index.js/'), 'Lib/Index.js')
})

check('pathKey folds case when caseInsensitive=true and preserves when false', () => {
  assert.equal(pathKey('C:\\Repos\\App\\lib\\Foo.js', { caseInsensitive: true }), 'c:/repos/app/lib/foo.js')
  assert.equal(pathKey('C:\\Repos\\App\\lib\\Foo.js', { caseInsensitive: false }), 'C:/Repos/App/lib/Foo.js')
})

check('caseFoldPath follows explicit override cleanly', () => {
  assert.equal(caseFoldPath('Src/Auth.JS', { caseInsensitive: true }), 'src/auth.js')
  assert.equal(caseFoldPath('Src/Auth.JS', { caseInsensitive: false }), 'Src/Auth.JS')
})

check('samePath matches case variants on case-insensitive FS', () => {
  assert.equal(samePath('C:/Repos/App/lib/x.js', 'c:/repos/app/lib/x.js', { caseInsensitive: true }), true)
  assert.equal(samePath('lib/Auth/Index.js', 'auth/index.js', { caseInsensitive: true }), true)
  assert.equal(samePath('LIB/sub', 'lib/sub/file.js', { caseInsensitive: true }), true)
})

check('samePath stays case-sensitive on POSIX', () => {
  assert.equal(samePath('C:/Repos/App/lib/x.js', 'c:/repos/app/lib/x.js', { caseInsensitive: false }), false)
  assert.equal(samePath('lib/Auth/Index.js', 'lib/auth/index.js', { caseInsensitive: false }), false)
  assert.equal(samePath('lib/auth/index.js', 'lib/auth/index.js', { caseInsensitive: false }), true)
})

check('pathInScope matches directory/glob case variants on Windows only', () => {
  assert.equal(pathInScope('Lib/Tools/Check.js', 'lib/tools/**', { caseInsensitive: true }), true)
  assert.equal(pathInScope('Lib/Tools/Check.js', 'lib/', { caseInsensitive: true }), true)
  assert.equal(pathInScope('Lib/Tools/Check.js', 'lib/tools/**', { caseInsensitive: false }), false)
  assert.equal(pathInScope('lib/tools/Check.js', 'lib/tools/**', { caseInsensitive: false }), true)
})

check('MEMLEDGER_CASE_SENSITIVE_FS=1 disables folding on win32', () => {
  const prev = process.env.MEMLEDGER_CASE_SENSITIVE_FS
  try {
    process.env.MEMLEDGER_CASE_SENSITIVE_FS = '1'
    assert.equal(isCaseInsensitiveFs(), false)
    assert.equal(samePath('Lib/A.js', 'lib/a.js'), false)
  } finally {
    if (prev === undefined) delete process.env.MEMLEDGER_CASE_SENSITIVE_FS
    else process.env.MEMLEDGER_CASE_SENSITIVE_FS = prev
  }
})

check('platformNote returns accurate mode label', () => {
  assert.equal(platformNote({ caseInsensitive: true }), 'case-insensitive (win32)')
  assert.equal(platformNote({ caseInsensitive: false }), 'case-sensitive (posix)')
})

check('canonicalEntryHash remains deterministic and unaffected by case folding helper', () => {
  const entry = {
    id: 'CL-20261222-01',
    title: 'Sample',
    date: '2026-12-22',
    type: '修复',
    status: '已落地',
    anchor: 'Lib/Foo.js::Bar',
    why: 'Testing hash stability',
    keywords: ['foo', 'bar'],
  }
  const h1 = canonicalEntryHash(entry)
  const h2 = canonicalEntryHash({ ...entry })
  assert.equal(h1, h2)
  assert.equal(h1.length, 64)
})

check('hashCases remains deterministic with mixed-case anchors', () => {
  const cases = [{
    id: 'C-001',
    run: 'node test/a.mjs',
    weight: 3,
    status: 'active',
    covers: ['Lib/Foo.js::Bar'],
    expect: { exit: 0 },
  }]
  assert.equal(hashCases(cases), hashCases(cases))
})

console.log(`\nALL PATH-CASE CHECKS PASSED (${passed} checks)`)
