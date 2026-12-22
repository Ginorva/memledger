// atomic-lock-smoke.mjs — B1 verification for #7 (atomic writes) & #25 (Windows lock hardening).

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isTransientFsError, renameWithRetry, writeFileAtomic } from '../lib/atomic-write.js'
import { withLedgerLock, LedgerManager } from '../lib/ledger-manager.js'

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

const root = mkdtempSync(join(tmpdir(), 'ml-atomic-lock-'))
try {
  console.log('1. atomic writes:')
  const target = join(root, 'nested', 'sample.md')
  check('writeFileAtomic creates parent dirs and writes content', () => {
    const res = writeFileAtomic(target, 'v1 content\n')
    assert.equal(res.ok, true)
    assert.equal(readFileSync(target, 'utf-8'), 'v1 content\n')
    const leftovers = readdirSync(join(root, 'nested')).filter((f) => f.endsWith('.tmp'))
    assert.equal(leftovers.length, 0)
  })

  check('writeFileAtomic with backup=true saves previous version to .bak', () => {
    writeFileAtomic(target, 'v2 content\n', { backup: true })
    assert.equal(readFileSync(target, 'utf-8'), 'v2 content\n')
    assert.equal(readFileSync(`${target}.bak`, 'utf-8'), 'v1 content\n')
  })

  check('isTransientFsError classifies EPERM/EBUSY/EACCES only', () => {
    assert.equal(isTransientFsError({ code: 'EPERM' }), true)
    assert.equal(isTransientFsError({ code: 'EBUSY' }), true)
    assert.equal(isTransientFsError({ code: 'EACCES' }), true)
    assert.equal(isTransientFsError({ code: 'ENOENT' }), false)
    assert.equal(isTransientFsError({ code: 'EEXIST' }), false)
  })

  check('renameWithRetry moves file cleanly', () => {
    const a = join(root, 'rename-a.txt')
    const b = join(root, 'rename-b.txt')
    writeFileSync(a, 'hello', 'utf-8')
    renameWithRetry(a, b)
    assert.equal(existsSync(a), false)
    assert.equal(readFileSync(b, 'utf-8'), 'hello')
  })

  check('LedgerManager creates backup on ledger updates and leaves no .tmp', () => {
    const ws = join(root, 'ws-ledger')
    mkdirSync(ws, { recursive: true })
    const mgr = new LedgerManager(ws)
    const addRes = mgr.add({
      id: 'CL-20261222-01',
      title: '原子写验证条目',
      date: '2026-12-22',
      type: '新功能',
      status: '已落地',
      anchor: 'lib/atomic-write.js::writeFileAtomic',
      why: '防止进程猝死导致整本台账截断',
      keywords: ['atomic', 'writeFileAtomic'],
    })
    assert.equal(addRes.success, true)
    assert.equal(existsSync(`${mgr.ledgerPath}.bak`), true)
    const docsFiles = readdirSync(join(ws, 'docs'))
    assert.equal(docsFiles.some((f) => f.endsWith('.tmp')), false)
  })

  console.log('2. lock hardening:')
  check('withLedgerLock acquires, writes owner metadata, and releases lock cleanly', () => {
    const ws = join(root, 'ws-lock-ok')
    mkdirSync(ws, { recursive: true })
    const lockDir = join(ws, 'docs', '.memledger.lock')
    let observedOwner = null
    const val = withLedgerLock(ws, () => {
      observedOwner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf-8'))
      return 42
    })
    assert.equal(val, 42)
    assert.equal(observedOwner.pid, process.pid)
    assert.equal(typeof observedOwner.nonce, 'string')
    assert.equal(typeof observedOwner.host, 'string')
    assert.equal(existsSync(lockDir), false)
  })

  check('withLedgerLock recovers stale lock cleanly via rename-then-remove', () => {
    const ws = join(root, 'ws-lock-stale')
    const lockDir = join(ws, 'docs', '.memledger.lock')
    mkdirSync(lockDir, { recursive: true })
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 99999, ts: Date.now() - 60_000 }), 'utf-8')
    const oldDate = new Date(Date.now() - 60_000)
    utimesSync(lockDir, oldDate, oldDate)
    const val = withLedgerLock(ws, () => 'recovered', { staleMs: 1000, maxRetries: 5, retryDelayMs: 5 })
    assert.equal(val, 'recovered')
    assert.equal(existsSync(lockDir), false)
  })

  check('withLedgerLock reports accurate diagnostics on fresh residual lock', () => {
    const ws = join(root, 'ws-lock-held')
    const lockDir = join(ws, 'docs', '.memledger.lock')
    mkdirSync(lockDir, { recursive: true })
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 12345, ts: Date.now(), host: 'test-host' }), 'utf-8')
    assert.throws(
      () => withLedgerLock(ws, () => 'never', { maxRetries: 2, retryDelayMs: 5, staleMs: 60_000 }),
      /pid=12345/,
    )
    assert.equal(existsSync(join(lockDir, 'owner.json')), true)
  })

  if (process.platform === 'win32') {
    await checkAsync('win32: unlock failure on CWD-held lock preserves owner.json and invokes onUnlockError', async () => {
      const ws = join(root, 'ws-lock-win32')
      const lockDir = join(ws, 'docs', '.memledger.lock')
      let child = null
      let unlockReport = null
      try {
        withLedgerLock(
          ws,
          () => {
            child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
              cwd: lockDir,
              stdio: 'ignore',
            })
            // Busy-wait briefly so the child process actually enters cwd=lockDir
            const end = Date.now() + 300
            while (Date.now() < end) { /* wait */ }
          },
          {
            onUnlockError(info) {
              unlockReport = info
            },
          },
        )
        assert.ok(unlockReport, 'expected onUnlockError to be invoked when directory is CWD-locked')
        assert.equal(existsSync(join(lockDir, 'owner.json')), true, 'owner.json must stay intact on failed release')
      } finally {
        if (child) {
          child.kill()
          await new Promise((r) => child.once('exit', r))
        }
      }
    })
  }

  console.log(`\nALL ATOMIC/LOCK CHECKS PASSED (${passed} checks)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
