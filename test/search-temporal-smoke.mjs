// search-temporal-smoke.mjs — B2 verification for #22, #26, #23, and #4:
// pre-limit filtering, foundTotal/shown, funnel separation, asOf true temporal
// filtering (dsh-loci semantics), bidirectional supersession, and real git commit/branch.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LedgerManager } from '../lib/ledger-manager.js'
import { searchTool } from '../lib/tools/search.js'
import { supersedesMap } from '../lib/supersede.js'
import { currentGitMeta, isSafeGitRevision, scanGitHistory } from '../lib/scanner-git.js'
import { statsRegistry } from '../lib/stats.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

async function checkAsync(name, fn) {
  await fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

const root = mkdtempSync(join(tmpdir(), 'ml-b2-search-'))
try {
  // 1. Seed a workspace with 3 superseded entries + 2 live entries + 1 expired entry + branch entries
  const mgr = new LedgerManager(root)
  const base = { type: '修复', status: '已落地', repo: 'demo', background: 'bg', change: 'chg', tradeoff: '无', verify: 'ok' }

  assert.equal(mgr.add({ ...base, id: 'CL-20261201-01', date: '2026-12-01', title: 'Alpha v1', anchor: 'lib/alpha.js::run', why: 'alpha v1', keywords: ['alpha', 'widget'] }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261202-01', date: '2026-12-02', title: 'Alpha v2', anchor: 'lib/alpha.js::run', why: 'alpha v2', keywords: ['alpha', 'widget'], supersedes: 'CL-20261201-01' }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261203-01', date: '2026-12-03', title: 'Alpha v3', anchor: 'lib/alpha.js::run', why: 'alpha v3', keywords: ['alpha', 'widget'], supersedes: 'CL-20261202-01' }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261210-01', date: '2026-12-10', title: 'Alpha live tip', anchor: 'lib/alpha.js::run', why: 'alpha v4 live', keywords: ['alpha', 'widget'], supersedes: 'CL-20261203-01' }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261204-01', date: '2026-12-04', title: 'Beta live', anchor: 'lib/beta.js::run', why: 'beta live', keywords: ['alpha', 'widget'] }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261202-02', date: '2026-12-02', title: 'Temp note', anchor: 'lib/temp.js::run', why: 'expires soon', invalidAt: '2026-12-04', keywords: ['alpha', 'widget'] }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261211-01', date: '2026-12-11', title: 'Main only', anchor: 'lib/main.js::run', why: 'main branch work', branch: 'main', keywords: ['branchtest', 'widget'] }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261211-02', date: '2026-12-11', title: 'Feat only', anchor: 'lib/feat.js::run', why: 'feat branch work', branch: 'feat/x', keywords: ['branchtest', 'widget'] }).success, true)
  assert.equal(mgr.add({ ...base, id: 'CL-20261211-03', date: '2026-12-11', title: 'Legacy no branch', anchor: 'lib/legacy.js::run', why: 'no branch set', keywords: ['branchtest', 'widget'] }).success, true)

  const tool = searchTool()

  await checkAsync('pre-limit supersession pruning prevents old entries starving live ones', async () => {
    const res = await tool.execute({ root, query: 'alpha', limit: 2 })
    assert.equal(res.ok, true)
    assert.equal(res.foundTotal, 3) // Alpha live tip + Beta live + Temp note
    assert.equal(res.total, 3)
    assert.equal(res.shown, 2)
    assert.equal(res.entries.length, 2)
    assert.equal(res.message.includes('命中 3 条（展示 2 条）'), true)
    assert.equal(res.message.includes('当前 limit=2'), true)
    assert.equal(res.message.includes('可展开全量'), false)
  })

  check('supersedesMap provides reverse links to predecessor IDs', () => {
    const rev = supersedesMap(mgr.readAllEntries())
    const tipKey = mgr.readAllEntries().find((e) => e.id === 'CL-20261210-01')
    assert.ok(tipKey)
    const preds = rev.get(tipKey.id) || [...rev.entries()].find(([k]) => k.endsWith('CL-20261210-01'))?.[1]
    assert.deepEqual(preds, ['CL-20261201-01', 'CL-20261202-01', 'CL-20261203-01'])
  })

  await checkAsync('bidirectional supersession label appears on successor entry', async () => {
    const res = await tool.execute({ root, query: 'Alpha live tip', limit: 5 })
    const tip = res.entries.find((e) => e.id === 'CL-20261210-01')
    assert.ok(tip)
    assert.deepEqual(tip.supersedesIds, ['CL-20261201-01', 'CL-20261202-01', 'CL-20261203-01'])
    assert.equal(res.message.includes('↳取代了 CL-20261201-01'), true)
  })

  await checkAsync('funnel separation excludes superseded rows when all=true&detail=true', async () => {
    const st = statsRegistry.get(root)
    st.searchHits = 0
    st.searchAdopted = 0
    st.historicalReads = 0
    const res = await tool.execute({ root, query: 'alpha', all: true, detail: true, limit: 10 })
    assert.equal(res.entries.length, 6)
    assert.equal(st.searchHits, 3) // only the 3 live entries
    assert.equal(st.searchAdopted, 3)
    assert.equal(st.historicalReads, 3) // the 3 superseded entries
  })

  await checkAsync('asOf true temporal filtering restores past state & labels later supersession', async () => {
    const st = statsRegistry.get(root)
    st.searchHits = 0
    st.searchAdopted = 0
    st.historicalReads = 0
    const res = await tool.execute({ root, query: 'alpha', asOf: '2026-12-05', limit: 10 })
    const ids = res.entries.map((e) => e.id)
    assert.equal(ids.includes('CL-20261203-01'), true, 'v3 was live on Dec 5')
    assert.equal(ids.includes('CL-20261210-01'), false, 'v4 did not exist on Dec 5')
    assert.equal(ids.includes('CL-20261202-02'), false, 'temp note expired on Dec 4')
    const v3 = res.entries.find((e) => e.id === 'CL-20261203-01')
    assert.equal(v3.supersededLaterBy, 'CL-20261210-01')
    assert.equal(res.message.includes('↳此后被 CL-20261210-01 取代'), true)
    assert.equal(st.searchHits, 0, 'asOf replay must not inflate delivered')
    assert.equal(st.searchAdopted, 0, 'asOf replay must not inflate expanded')
    assert.ok(st.historicalReads >= 1)
  })

  await checkAsync('asOf at later date shows successor instead of superseded predecessor', async () => {
    const res = await tool.execute({ root, query: 'alpha', asOf: '2026-12-12', limit: 10 })
    const ids = res.entries.map((e) => e.id)
    assert.equal(ids.includes('CL-20261210-01'), true)
    assert.equal(ids.includes('CL-20261203-01'), false)
  })

  await checkAsync('branch fence hides other branches while keeping legacy entries without branch', async () => {
    const res = await tool.execute({ root, query: 'branchtest', branch: 'feat/x', limit: 10 })
    const ids = res.entries.map((e) => e.id).sort()
    assert.deepEqual(ids, ['CL-20261211-02', 'CL-20261211-03'])
    assert.equal(res.branchFiltered, 1)
  })

  check('currentGitMeta returns empty strings outside git repo (never fake HEAD)', () => {
    const nonGit = mkdtempSync(join(tmpdir(), 'ml-nongit-'))
    try {
      const meta = currentGitMeta(nonGit)
      assert.equal(meta.commit, '')
      assert.equal(meta.branch, '')
    } finally {
      rmSync(nonGit, { recursive: true, force: true })
    }
  })

  check('currentGitMeta reads real short SHA and branch name in git repo', () => {
    const gitDir = mkdtempSync(join(tmpdir(), 'ml-git-'))
    try {
      execFileSync('git', ['-C', gitDir, 'init', '-b', 'feat/demo'], { stdio: 'ignore' })
      execFileSync('git', ['-C', gitDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
      execFileSync('git', ['-C', gitDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
      writeFileSync(join(gitDir, 'a.txt'), 'hi\n', 'utf-8')
      execFileSync('git', ['-C', gitDir, 'add', 'a.txt'], { stdio: 'ignore' })
      execFileSync('git', ['-C', gitDir, 'commit', '-m', 'init'], { stdio: 'ignore' })
      const meta = currentGitMeta(gitDir)
      assert.match(meta.commit, /^[0-9a-f]{7,}$/)
      assert.equal(meta.branch, 'feat/demo')
    } finally {
      rmSync(gitDir, { recursive: true, force: true })
    }
  })

  check('isSafeGitRevision accepts SHAs/refs and rejects option-like or path-injection revisions', () => {
    assert.equal(isSafeGitRevision('ea8b605'), true)
    assert.equal(isSafeGitRevision('HEAD~1'), true)
    assert.equal(isSafeGitRevision('feat/demo'), true)
    assert.equal(isSafeGitRevision('--output=C:/pwn'), false)
    assert.equal(isSafeGitRevision('-n1'), false)
    assert.equal(isSafeGitRevision('HEAD:package.json'), false)
    assert.equal(isSafeGitRevision('abc d'), false)
    assert.equal(isSafeGitRevision(''), false)
  })

  check('scanGitHistory passes repoDir as argv (no shell) and still recovers fix commits', () => {
    const special = mkdtempSync(join(tmpdir(), 'ml-git-special-&$(x)-'))
    try {
      execFileSync('git', ['-C', special, 'init', '-b', 'main'], { stdio: 'ignore' })
      execFileSync('git', ['-C', special, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
      execFileSync('git', ['-C', special, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
      writeFileSync(join(special, 'a.txt'), 'hi\n', 'utf-8')
      execFileSync('git', ['-C', special, 'add', 'a.txt'], { stdio: 'ignore' })
      execFileSync('git', ['-C', special, 'commit', '-m', 'fix: special path guard'], { stdio: 'ignore' })
      const rows = scanGitHistory(special, 10)
      assert.equal(rows.length, 1)
      assert.match(rows[0].subject, /special path guard/)
      const src = readFileSync(new URL('../lib/scanner-git.js', import.meta.url), 'utf8')
      assert.equal(/\bexecSync\b/.test(src), false, 'scanner-git must not use execSync')
    } finally {
      rmSync(special, { recursive: true, force: true })
    }
  })

  console.log(`\nALL B2 SEARCH/TEMPORAL CHECKS PASSED (${passed} checks)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
