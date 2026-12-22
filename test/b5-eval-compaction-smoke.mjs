// b5-eval-compaction-smoke.mjs — B5 verification for #21, #10, and #13:
// effective constraint count, judge sensitivity band, 3-segment contract scoring,
// post-compaction re-anchoring summary, and live-lock guard.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyCaseSegment,
  effectiveConstraintCount,
  judgeSensitivity,
  redundancyRatio,
  splitSuiteScores,
  summarizeConstraintMetrics,
} from '../lib/constraint-count.js'
import { buildReanchorSummary, createLivelockGuard } from '../lib/compaction-hook.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { createRequirement } from '../lib/requirements.js'
import { hashCases } from '../lib/suite.js'
import { charCount } from '../lib/text-util.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

console.log('1. effective constraint count & judge sensitivity (#21):')
check('effectiveConstraintCount returns null on 0 samples (never 0)', () => {
  assert.equal(effectiveConstraintCount(['C-1', 'C-2'], []), null)
  assert.equal(effectiveConstraintCount([], [{ 'C-1': true }]), null)
  assert.equal(redundancyRatio(2, null), null)
})

check('identical-outcome tests collapse into 1 effective constraint', () => {
  const runs = [
    { 'C-1': true, 'C-2': true, 'C-3': false },
    { 'C-1': false, 'C-2': false, 'C-3': true },
  ]
  assert.equal(effectiveConstraintCount(['C-1', 'C-2', 'C-3'], runs), 2)
  assert.equal(redundancyRatio(3, 2), 0.3333)
})

check('judgeSensitivity marks single judge as unmeasured and computes spread for >=2', () => {
  assert.equal(judgeSensitivity([]).measured, false)
  assert.equal(judgeSensitivity([88]).measured, false)
  assert.equal(judgeSensitivity([88]).band, null)
  const sens = judgeSensitivity([82, 90, 86])
  assert.equal(sens.measured, true)
  assert.deepEqual(sens.band, [82, 90])
  assert.equal(sens.spread, 8)
})

console.log('2. 3-segment contract score splitting (#10):')
check('splitSuiteScores separates routing / adherence / scope and nulls empty segments', () => {
  const cases = [
    { id: 'C-1', title: 'search routing check', covers: ['lib/search.js'], weight: 2 },
    { id: 'C-2', title: 'scope fence check', covers: ['lib/scope-fence.js'], weight: 3 },
  ]
  const results = [
    { id: 'C-1', ok: true, weight: 2, status: 'active' },
    { id: 'C-2', ok: false, weight: 3, status: 'active' },
  ]
  assert.equal(classifyCaseSegment(cases[0]), 'routing')
  assert.equal(classifyCaseSegment(cases[1]), 'scope')
  const split = splitSuiteScores(results, cases)
  assert.equal(split.routing.score, 100)
  assert.equal(split.scope.score, 0)
  assert.equal(split.adherence.score, null)
})

check('hashCases invariant and summarizeConstraintMetrics work together', () => {
  const cases = [{ id: 'C-1', run: 'node test/a.mjs', weight: 1, status: 'active', covers: ['lib/a.js'], expect: { exit: 0 } }]
  assert.equal(hashCases(cases), hashCases(cases))
  const sum = summarizeConstraintMetrics(['C-1'], { runs: [], judgeScores: [90] })
  assert.equal(sum.effectiveConstraints, null)
  assert.equal(sum.scoreBand, null)
})

console.log('3. post-compaction re-anchoring & live-lock guard (#13):')
check('createLivelockGuard triggers after maxReads inside window and resets cleanly', () => {
  const guard = createLivelockGuard({ maxReads: 2, windowMs: 10_000 })
  assert.equal(guard.check('lib/a.js', 1000).allowed, true)
  assert.equal(guard.check('lib/a.js', 2000).allowed, true)
  const third = guard.check('lib/a.js', 3000)
  assert.equal(third.allowed, false)
  assert.equal(third.livelock, true)
  // After window expires, reads are allowed again
  assert.equal(guard.check('lib/a.js', 20_000).allowed, true)
  guard.reset()
  assert.equal(guard.check('lib/a.js', 20_001).count, 1)
})

const root = mkdtempSync(join(tmpdir(), 'ml-b5-'))
try {
  check('buildReanchorSummary stays compact and surfaces vetos & open requirements', () => {
    const mgr = new LedgerManager(root)
    mgr.add({
      id: 'CL-20261222-01',
      title: '禁止回退的旧缓存方案',
      date: '2026-12-22',
      type: '决策',
      status: '搁置',
      anchor: 'lib/cache.js::store',
      why: '内存膨胀严重，仅在 LRU 改造后重评估',
      keywords: ['cache', 'lru'],
    })
    createRequirement(root, { title: '测试进行中需求', ask: 'test', date: '2026-12-22' })
    const summary = buildReanchorSummary(root, { maxChars: 600 })
    assert.equal(summary.ok, true)
    assert.equal(summary.counts.entries, 1)
    assert.equal(summary.counts.vetos, 1)
    assert.equal(summary.counts.openRequirements, 1)
    assert.ok(charCount(summary.text) <= 600)
    assert.equal(summary.text.includes('CL-20261222-01'), true)
    assert.equal(summary.text.includes('RQ-20261222-01'), true)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nALL B5 EVAL/COMPACTION CHECKS PASSED (${passed} checks)`)
