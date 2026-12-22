// v061-proof-of-value-smoke.mjs — v0.6.1 verification for A (autopsy), B (incidents/receipts), C (README hero).

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGitAutopsy } from '../lib/autopsy.js'
import { recordIncident, readIncidents, summarizeIncidents } from '../lib/incidents.js'
import { runCli } from '../lib/cli.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { checkTool } from '../lib/tools/check.js'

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

const root = mkdtempSync(join(tmpdir(), 'ml-v061-'))
try {
  console.log('1. autopsy (A):')
  check('runGitAutopsy handles non-git dir cleanly without writing files', () => {
    const nonGit = join(root, 'non-git')
    mkdirSync(nonGit, { recursive: true })
    const res = runGitAutopsy(nonGit)
    assert.equal(res.ok, false)
    assert.equal(res.isGitRepo, false)
  })

  const repo = join(root, 'git-repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  writeFileSync(join(repo, 'src', 'hot.js'), 'export const v = 1\n', 'utf-8')
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: initial hot module'], { stdio: 'ignore' })
  writeFileSync(join(repo, 'src', 'hot.js'), 'export const v = 2\n', 'utf-8')
  execFileSync('git', ['-C', repo, 'commit', '-am', 'fix: edge case in hot'], { stdio: 'ignore' })
  writeFileSync(join(repo, 'src', 'hot.js'), 'export const v = 1\n', 'utf-8')
  execFileSync('git', ['-C', repo, 'commit', '-am', 'revert: undo hot change'], { stdio: 'ignore' })

  check('runGitAutopsy finds hotspots, reverts, and untestedHotspots from real git log', () => {
    const res = runGitAutopsy(repo, { days: 30 })
    assert.equal(res.ok, true)
    assert.equal(res.commitsScanned, 3)
    assert.equal(res.hotspots[0].file, 'src/hot.js')
    assert.equal(res.hotspots[0].fixes, 1)
    assert.equal(res.hotspots[0].reverts, 1)
    assert.equal(res.reverts.length, 1)
    assert.equal(res.untestedHotspots.length, 1)
    assert.equal(res.message.includes('src/hot.js'), true)
  })

  console.log('2. incident receipts (B):')
  const ws = join(root, 'ws')
  mkdirSync(ws, { recursive: true })
  check('empty receipt honestly reports 0 interceptions with no fake numbers', () => {
    const s = summarizeIncidents(ws)
    assert.equal(s.total, 0)
    assert.equal(s.message.includes('0 条真实拦截事件'), true)
  })

  check('recordIncident and summarizeIncidents track concrete events by kind', () => {
    recordIncident(ws, { kind: 'failure-recall', entryId: 'CL-1', anchor: 'a.js', detail: 'matched EPERM fix' })
    recordIncident(ws, { kind: 'contract-catch', entryId: 'C-057', anchor: 'mem-ledger', detail: 'exit 1' })
    assert.equal(readIncidents(ws).length, 2)
    const s = summarizeIncidents(ws, { days: 7 })
    assert.equal(s.total, 2)
    assert.equal(s.byKind['failure-recall'], 1)
    assert.equal(s.byKind['contract-catch'], 1)
    assert.equal(s.message.includes('CL-1'), true)
  })

  await checkAsync('ledger_check records rollback-guard incident on repeated-repair verdict', async () => {
    const wsCheck = join(root, 'ws-check')
    mkdirSync(join(wsCheck, 'lib'), { recursive: true })
    writeFileSync(join(wsCheck, 'lib', 'target.js'), 'export function run() {}\n', 'utf-8')
    const mgr = new LedgerManager(wsCheck)
    mgr.add({
      id: 'CL-20261201-01',
      title: 'First fix',
      date: '2026-12-01',
      type: '修复',
      status: '已落地',
      anchor: 'lib/target.js::run',
      why: 'first repair',
      keywords: ['target', 'run'],
    })
    mgr.add({
      id: 'CL-20261202-01',
      title: 'Second fix',
      date: '2026-12-02',
      type: '修复',
      status: '已落地',
      anchor: 'lib/target.js::run',
      why: 'second repair',
      keywords: ['target', 'run'],
      supersedes: 'CL-20261201-01',
    })
    const tool = checkTool()
    const out = await tool.execute({ root: wsCheck, paths: ['lib/target.js'] })
    assert.equal(out.verdicts[0].verdict, 'repeated-repair')
    const sum = summarizeIncidents(wsCheck)
    assert.equal(sum.byKind['rollback-guard'], 1)
  })

  console.log('3. CLI wiring:')
  await checkAsync('CLI autopsy & receipts return exit 0 with structured JSON', async () => {
    let out1 = ''
    const c1 = await runCli(['autopsy', '--root', repo, '--json'], { stdout: (t) => { out1 += t }, stderr: () => {} })
    assert.equal(c1, 0)
    assert.equal(JSON.parse(out1).hotspots[0].file, 'src/hot.js')

    let out2 = ''
    const c2 = await runCli(['receipts', '--root', ws, '--json'], { stdout: (t) => { out2 += t }, stderr: () => {} })
    assert.equal(c2, 0)
    assert.equal(JSON.parse(out2).total, 2)
  })

  console.log('4. README hero (C):')
  check('README.md and README.en.md lead with autopsy & receipts', () => {
    const zh = readFileSync(new URL('../README.md', import.meta.url), 'utf-8')
    const en = readFileSync(new URL('../README.en.md', import.meta.url), 'utf-8')
    assert.equal(zh.includes('npx dsh-memledger autopsy'), true)
    assert.equal(zh.includes('npx dsh-memledger receipts'), true)
    assert.equal(en.includes('npx dsh-memledger autopsy'), true)
    assert.equal(en.includes('npx dsh-memledger receipts'), true)
  })

  console.log(`\nALL V0.6.1 PROOF-OF-VALUE CHECKS PASSED (${passed} checks)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
