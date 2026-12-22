// time-encoding-smoke.mjs — B1 verification for #17 & #20:
// local calendar day, endOfLocalDay validity, code-point truncation, read-side encoding layer.

import assert from 'node:assert/strict'
import { localDayOf, localDateTimeOf, parseDay, endOfLocalDay, compareDay, daysSinceDay } from '../lib/time-util.js'
import { charCount, clipCounted, cutHead } from '../lib/text-util.js'
import { ENCODING_V1, ENCODING_V2, encodingOf, normalizeForRead, oldEncodingEntries, applyReadPolicy } from '../lib/encoding.js'
import { validityOf } from '../lib/validity.js'
import { lintCoreToolSpecs, TOOL_DESC_CHAR_CAP } from '../lib/rule-lint.js'
import { canonicalEntryHash } from '../lib/entry-hash.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

console.log('1. time-util & validity:')
check('localDayOf formats local calendar date', () => {
  const d = new Date(2026, 11, 22, 0, 15, 0)
  assert.equal(localDayOf(d), '2026-12-22')
})

check('localDateTimeOf formats local YYYY-MM-DD HH:mm', () => {
  const d = new Date(2026, 11, 22, 6, 5, 0)
  assert.equal(localDateTimeOf(d), '2026-12-22 06:05')
})

check('parseDay returns local midnight and rejects invalid calendar dates', () => {
  const d = parseDay('2026-12-21')
  assert.equal(d.getFullYear(), 2026)
  assert.equal(d.getMonth(), 11)
  assert.equal(d.getDate(), 21)
  assert.equal(d.getHours(), 0)
  assert.equal(parseDay('2026-02-30'), null)
  assert.equal(parseDay('2026-12-21T00:00:00Z'), null)
})

check('endOfLocalDay resolves day-only strings to 23:59:59.999 local time', () => {
  const end = new Date(endOfLocalDay('2026-12-21'))
  assert.equal(end.getFullYear(), 2026)
  assert.equal(end.getMonth(), 11)
  assert.equal(end.getDate(), 21)
  assert.equal(end.getHours(), 23)
  assert.equal(end.getMinutes(), 59)
  assert.equal(end.getSeconds(), 59)
  assert.equal(end.getMilliseconds(), 999)
})

check('validityOf keeps day-only invalidAt valid at local 12:00 and revokes next day', () => {
  const entry = { id: 'CL-20261221-01', status: '已落地', invalidAt: '2026-12-21' }
  const noon = new Date(2026, 11, 21, 12, 0, 0).getTime()
  const nextMorning = new Date(2026, 11, 22, 0, 0, 1).getTime()
  assert.equal(validityOf(entry, { nowMs: noon }).state, 'valid')
  assert.equal(validityOf(entry, { nowMs: nextMorning }).state, 'revoked')
  assert.equal(validityOf(entry, { nowMs: nextMorning }).reason, 'expired')
})

check('validityOf preserves exact instant semantics for full ISO timestamps', () => {
  const entry = { id: 'CL-20261221-02', status: '已落地', invalidAt: '2026-12-21T00:00:00Z' }
  assert.equal(validityOf(entry, { nowMs: Date.parse('2026-12-20T23:59:59Z') }).state, 'valid')
  assert.equal(validityOf(entry, { nowMs: Date.parse('2026-12-21T00:00:00Z') }).state, 'revoked')
})

check('compareDay and daysSinceDay follow local calendar day', () => {
  assert.ok(compareDay('2026-12-20', '2026-12-21') < 0)
  assert.equal(compareDay('2026-12-21', '2026-12-21'), 0)
  const now = new Date(2026, 11, 22, 10, 0, 0)
  assert.equal(daysSinceDay('2026-12-22', now), 0)
  assert.equal(daysSinceDay('2026-12-21', now), 1)
  assert.equal(daysSinceDay('2026-12-23', now), -1)
})

console.log('2. text-util & code-point caps:')
check('charCount counts emoji as 1 code point', () => {
  assert.equal(charCount('😀'), 1)
  assert.equal(charCount('a😀b'), 3)
  assert.equal(charCount(''), 0)
})

check('clipCounted and cutHead never bisect surrogate pairs', () => {
  const input = 'y'.repeat(27) + '😀' + 'zzzz'
  const c1 = clipCounted(input, 28)
  const c2 = cutHead(input, 28, '…', 30)
  assert.equal(hasLoneSurrogate(c1), false)
  assert.equal(hasLoneSurrogate(c2), false)
  assert.equal(charCount(c1), 28)
  assert.equal(c1.endsWith('😀'), true)
  const exact = 'x'.repeat(20)
  assert.equal(cutHead(exact, 19, '…', 20), exact)
})

check('lintCoreToolSpecs measures description cap in code points', () => {
  const emojiDesc = '😀'.repeat(TOOL_DESC_CHAR_CAP)
  assert.equal(emojiDesc.length, TOOL_DESC_CHAR_CAP * 2) // UTF-16 units exceed cap
  const res = lintCoreToolSpecs([{ name: 't', description: emojiDesc, parameters: {} }])
  assert.equal(res.violations.some((v) => v.rule === 'tool-desc-cap'), false)
})

console.log('3. encoding read-side layer:')
check('encodingOf defaults legacy entries to v1-utc-day and recognizes v2-local-day', () => {
  const oldEntry = { id: 'CL-20261201-01', date: '2026-12-01', title: 'Old', why: 'Old why', anchor: 'a.js', keywords: ['a', 'b'], status: '已落地', type: '修复' }
  const newEntry = { ...oldEntry, id: 'CL-20261222-01', encoding: ENCODING_V2 }
  assert.equal(encodingOf(oldEntry), ENCODING_V1)
  assert.equal(encodingOf(newEntry), ENCODING_V2)
})

check('normalizeForRead is pure and preserves canonicalEntryHash', () => {
  const entry = {
    id: 'CL-20261201-01',
    date: '2026-12-01',
    occurredAt: '2026-12-01T23:30:00Z',
    title: 'Old',
    why: 'Old why',
    anchor: 'a.js',
    keywords: ['a', 'b'],
    status: '已落地',
    type: '修复',
  }
  const before = canonicalEntryHash(entry)
  const view = normalizeForRead(entry)
  assert.equal(view._readEncoding, ENCODING_V1)
  assert.equal(typeof view._normalizedDay, 'string')
  assert.equal(entry._readEncoding, undefined)
  assert.equal(canonicalEntryHash(entry), before)
})

check('oldEncodingEntries and applyReadPolicy hide/include correctly', () => {
  const list = [
    { id: 'CL-1', date: '2026-12-01' },
    { id: 'CL-2', date: '2026-12-22', encoding: ENCODING_V2 },
  ]
  assert.equal(oldEncodingEntries(list).length, 1)
  const warnRes = applyReadPolicy(list, 'include-warn')
  assert.equal(warnRes.entries.length, 2)
  assert.equal(warnRes.oldEncodingCount, 1)
  assert.equal(warnRes.hiddenCount, 0)
  const hideRes = applyReadPolicy(list, 'hide-old')
  assert.equal(hideRes.entries.length, 1)
  assert.equal(hideRes.entries[0].id, 'CL-2')
  assert.equal(hideRes.hiddenCount, 1)
})

console.log(`\nALL TIME/ENCODING CHECKS PASSED (${passed} checks)`)
