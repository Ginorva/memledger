// b4-lifecycle-evidence-smoke.mjs — B4 verification for #8/#11/#14, #3/#18/#24/#27, #5, #6:
// two-phase idempotency keys, action evidence & missed-write ledger, falsifiable predictions,
// evidence assembly & tiered conflict mediation, 14-day reversible retirement, append-only approval log.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LedgerManager } from '../lib/ledger-manager.js'
import {
  commitIdempotencyKey,
  loadIdempotencyStore,
  releaseIdempotencyKey,
  reserveIdempotencyKey,
} from '../lib/idempotency.js'
import {
  assembleEvidenceBundle,
  evaluateActionEvidence,
  evaluatePrediction,
  formatConflictMediation,
  listMissedWrites,
  readPredictions,
  recordMissedWrite,
  recordPrediction,
  resolveMissedWrite,
} from '../lib/evidence-chain.js'
import { listRetirements, restoreEntry, retireEntry, retirementStateOf, readRetirementEvents } from '../lib/retirement.js'
import { appendApprovalEvent, latestApprovalFromLog, readApprovalHistory } from '../lib/approval-log.js'
import { setEntryApproval } from '../lib/approval.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

const root = mkdtempSync(join(tmpdir(), 'ml-b4-'))
try {
  console.log('1. two-phase idempotency (#8/#11/#14):')
  check('reserve → conflict/in-flight → commit → replay & bounded cap', () => {
    const r1 = reserveIdempotencyKey(root, 'k-1', 'hash-a', { entryId: 'CL-1', nowMs: 1000 })
    assert.equal(r1.status, 'reserved')
    assert.equal(reserveIdempotencyKey(root, 'k-1', 'hash-a', { nowMs: 2000 }).status, 'in-flight')
    assert.equal(reserveIdempotencyKey(root, 'k-1', 'hash-b', { nowMs: 2000 }).status, 'conflict')
    commitIdempotencyKey(root, 'k-1', 'CL-1', 'hash-a', { nowMs: 3000 })
    const replay = reserveIdempotencyKey(root, 'k-1', 'hash-a', { nowMs: 4000 })
    assert.equal(replay.status, 'replay')
    assert.equal(replay.entryId, 'CL-1')
    assert.equal(reserveIdempotencyKey(root, 'k-1', 'hash-b', { nowMs: 4000 }).status, 'conflict')

    // Release clears uncommitted key but never wipes committed key
    reserveIdempotencyKey(root, 'k-temp', 'hash-t', { nowMs: 1000 })
    assert.equal(releaseIdempotencyKey(root, 'k-temp'), true)
    assert.equal(releaseIdempotencyKey(root, 'k-1'), false)

    // Bounded capacity eviction
    reserveIdempotencyKey(root, 'k-2', 'hash-2', { maxKeys: 2, nowMs: 5000 })
    reserveIdempotencyKey(root, 'k-3', 'hash-3', { maxKeys: 2, nowMs: 6000 })
    assert.ok(Object.keys(loadIdempotencyStore(root).keys).length <= 2)
  })

  check('LedgerManager.add honors idempotencyKey replay & conflict without duplicate write', () => {
    const mgr = new LedgerManager(root)
    const entry = {
      id: 'CL-20261222-01',
      title: '幂等验证条目',
      date: '2026-12-22',
      type: '修复',
      status: '已落地',
      anchor: 'lib/idempotency.js::reserveIdempotencyKey',
      why: '验证同 key 同内容重放不产生第二条',
      keywords: ['idempotency', 'replay'],
    }
    const first = mgr.add(entry, { idempotencyKey: 'req-100' })
    assert.equal(first.success, true)
    const second = mgr.add(entry, { idempotencyKey: 'req-100' })
    assert.equal(second.success, true)
    assert.equal(second.replayed, true)
    assert.equal(mgr.readPrimaryEntries().length, 1)
    const conflict = mgr.add({ ...entry, id: 'CL-20261222-02', why: '不同内容' }, { idempotencyKey: 'req-100' })
    assert.equal(conflict.success, false)
    assert.equal(conflict.errorCode, 'IDEMPOTENCY_CONFLICT')
    assert.equal(mgr.readPrimaryEntries().length, 1)
  })

  console.log('2. evidence chain & tiered conflict delivery (#3/#18/#24/#27):')
  check('evaluateActionEvidence distinguishes backed vs unbacked entries', () => {
    const weak = evaluateActionEvidence({ id: 'CL-1', commit: 'HEAD', verify: '自动记录' })
    assert.equal(weak.hasEvidence, false)
    const strong = evaluateActionEvidence({ id: 'CL-2', commit: 'abc1234', basis: 'bench report', probe: 'node test/a.mjs', verify: 'node test/a.mjs' })
    assert.equal(strong.hasEvidence, true)
    assert.equal(strong.strong, true)
  })

  check('missed-writes ledger records and resolves open items', () => {
    const mw = recordMissedWrite(root, { anchor: 'lib/x.js::f', summary: 'forgot to log fix' })
    assert.equal(listMissedWrites(root).open.length, 1)
    resolveMissedWrite(root, mw.id, { entryId: 'CL-20261222-01' })
    const after = listMissedWrites(root)
    assert.equal(after.open.length, 0)
    assert.equal(after.resolved.length, 1)
  })

  check('predictions never report unmeasured as confirmed and detect falsified outcomes', () => {
    assert.equal(evaluatePrediction({ expected: '0ms' }).status, 'unmeasured')
    const p1 = recordPrediction(root, 'CL-20261222-01', { expected: 'pass', actual: 'fail', metric: 'exit' })
    assert.equal(p1.verdict, 'falsified')
    assert.equal(readPredictions(root, 'CL-20261222-01').length, 1)
  })

  check('assembleEvidenceBundle & formatConflictMediation default to strict-facts-only', () => {
    const bundle = assembleEvidenceBundle(
      { id: 'CL-20261222-01', anchor: 'a.js', date: '2026-12-22', commit: 'abc1234', signals: ['EPERM'] },
      { supersedesIds: ['CL-20261201-01'] },
    )
    assert.equal(bundle.evidenceStatus, 'backed')
    assert.ok(bundle.evidence.length >= 3)

    const strict = formatConflictMediation(
      { id: 'CL-A', date: '2026-12-01', why: 'plausible wrong story' },
      { id: 'CL-B', date: '2026-12-02', why: 'other story' },
    )
    assert.equal(strict.tier, 'strict-facts-only')
    assert.equal('agentExplanation' in strict.entries[0], false)
    assert.equal(strict.warning, '')

    const optIn = formatConflictMediation(
      { id: 'CL-A', date: '2026-12-01', why: 'plausible wrong story' },
      { id: 'CL-B', date: '2026-12-02', why: 'other story' },
      { includeAgentExplanation: true },
    )
    assert.equal(optIn.tier, 'with-explanation')
    assert.equal(optIn.entries[0].agentExplanation, 'plausible wrong story')
    assert.ok(optIn.warning.length > 0)
  })

  console.log('3. reversible 14-day retirement (#5):')
  check('retireEntry enters pending-retire, restores inside window, expires after 14 days', () => {
    const t0 = Date.UTC(2026, 11, 1)
    const ret = retireEntry(root, 'CL-RET-1', { reason: 'anchor gone', nowMs: t0 })
    assert.equal(ret.ok, true)
    assert.equal(retirementStateOf(readRetirementEvents(root), 'CL-RET-1', t0 + 5 * 86400_000).state, 'pending-retire')
    assert.equal(retirementStateOf(readRetirementEvents(root), 'CL-RET-1', t0 + 15 * 86400_000).state, 'retired')
    assert.equal(listRetirements(root, t0 + 2 * 86400_000).pending.length, 1)
    assert.equal(restoreEntry(root, 'CL-RET-1', { nowMs: t0 + 15 * 86400_000 }).ok, false)
    assert.equal(restoreEntry(root, 'CL-RET-1', { nowMs: t0 + 5 * 86400_000 }).ok, true)
    assert.equal(retirementStateOf(readRetirementEvents(root), 'CL-RET-1', t0 + 6 * 86400_000).state, 'active')
  })

  console.log('4. append-only approval log (#6):')
  check('appendApprovalEvent requires real human identity and setEntryApproval logs events', () => {
    assert.equal(appendApprovalEvent(root, { entryId: 'CL-X', action: 'approved', actor: 'unknown' }).ok, false)
    assert.equal(appendApprovalEvent(root, { entryId: 'CL-X', action: 'approved', actor: 'bot', actorKind: 'agent' }).ok, false)

    const res1 = setEntryApproval(root, 'CL-20261222-01', 'approve', { channel: 'cli', approvedBy: 'operator:alice' })
    assert.equal(res1.ok, true)
    const res2 = setEntryApproval(root, 'CL-20261222-01', 'reject', { channel: 'cli', approvedBy: 'operator:bob', reason: 'recheck' })
    assert.equal(res2.ok, true)
    const hist = readApprovalHistory(root, 'CL-20261222-01')
    assert.equal(hist.length, 2)
    assert.equal(hist[0].actor, 'operator:alice')
    assert.equal(hist[1].actor, 'operator:bob')
    assert.equal(latestApprovalFromLog(root, 'CL-20261222-01').action, 'rejected')
  })

  console.log(`\nALL B4 LIFECYCLE/EVIDENCE CHECKS PASSED (${passed} checks)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
