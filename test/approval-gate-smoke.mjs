// Smoke test for human approval gate, approvedSha256 TOCTOU protection,
// non-destructive archiving, and CLI channel boundary.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalEntryHash, evaluateApproval, setEntryApproval } from '../lib/approval.js'
import { runCli } from '../lib/cli.js'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-approval-gate')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function write(relative, body) {
  const target = join(LAB, relative)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, body, 'utf-8')
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  write('src/gate.js', 'export function enforceGate() { return true }\n')
  write('src/old.js', 'export function legacyWork() { return 1 }\n')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const checkTool = registered.get('ledger_check')
  const searchTool = registered.get('ledger_search')

  // 1. Agent write creates approval='pending', evidenceGate.sufficient === false
  const addRes = await addTool.execute({
    root: LAB,
    title: '启用严格闸门校验',
    type: '决策',
    status: '已落地',
    anchor: 'src/gate.js::enforceGate',
    why: '防止未经授权的策略变更绕过审计。',
    verify: 'node test/approval-gate-smoke.mjs',
    signals: ['GATE_BYPASS_ERR'],
    keywords: ['闸门', 'enforceGate'],
  }, { agent: { id: 'ses-1' } })
  check('1a. agent add succeeds', addRes.ok === true, JSON.stringify(addRes))

  const chkPending = await checkTool.execute({ root: LAB, paths: ['src/gate.js'] })
  check(
    '1b. pending entry causes evidenceGate.sufficient === false',
    chkPending.evidenceGate?.sufficient === false &&
      chkPending.evidenceGate?.missing?.some((m) => m.includes('approval=pending')),
    JSON.stringify(chkPending.evidenceGate),
  )

  // 2. CLI approve binds approvedSha256 -> sufficient === true
  let cliOut = ''
  const approveCode = await runCli(
    ['approve', addRes.entryId, '--root', LAB, '--operator-id', 'reviewer', '--json'],
    { stdout: (s) => { cliOut += s }, stderr: () => {}, channel: 'cli' },
  )
  const approveParsed = JSON.parse(cliOut)
  const mgr = new LedgerManager(LAB)
  const approvedEntry = mgr.readPrimaryEntries().find((e) => e.id === addRes.entryId)
  check(
    '2a. CLI approve binds approvedSha256',
    approveCode === 0 &&
      approveParsed.ok === true &&
      approvedEntry?.approval === 'approved' &&
      approvedEntry?.approvedSha256 === canonicalEntryHash(approvedEntry),
    JSON.stringify({ approveParsed, approvedEntry }),
  )

  const chkApproved = await checkTool.execute({ root: LAB, paths: ['src/gate.js'] })
  check(
    '2b. approved entry passes evidenceGate',
    chkApproved.evidenceGate?.sufficient === true,
    JSON.stringify(chkApproved.evidenceGate),
  )

  // 3. Approved entry sits in binding and stays surfaced on second check
  const chkApproved2 = await checkTool.execute({ root: LAB, paths: ['src/gate.js'] })
  const secondEntry = chkApproved2.verdicts[0]?.entries?.find((e) => e.id === addRes.entryId)
  check(
    '3. approved entry is binding and stays surfaced on 2nd check',
    chkApproved.evidenceGate?.binding?.includes(addRes.entryId) &&
      Boolean(secondEntry) &&
      secondEntry.deliveredInSession === false,
    JSON.stringify({ binding: chkApproved.evidenceGate?.binding, secondEntry }),
  )

  // 4. Tampering with approved entry content breaks approvedSha256 (stale / TOCTOU)
  const ledgerFile = join(LAB, 'docs', '变更台账.md')
  const tampered = readFileSync(ledgerFile, 'utf-8').replace('防止未经授权的策略变更绕过审计。', '悄悄放开所有策略校验。')
  writeFileSync(ledgerFile, tampered, 'utf-8')
  const tamperedEntry = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === addRes.entryId)
  const staleEval = evaluateApproval(tamperedEntry)
  const chkTampered = await checkTool.execute({ root: LAB, paths: ['src/gate.js'] })
  check(
    '4. content edit after approval invalidates hash (stale)',
    staleEval.state === 'stale' &&
      chkTampered.evidenceGate?.sufficient === false &&
      chkTampered.evidenceGate?.missing?.some((m) => m.includes('已被改动')),
    JSON.stringify({ staleEval, gate: chkTampered.evidenceGate }),
  )

  // 5. Archiving preserves audit fields (`approved*`, `signals`, `why`) and stays searchable
  const oldAdd = await addTool.execute({
    root: LAB,
    title: '旧历史已落地记录',
    type: '修复',
    status: '已落地',
    anchor: 'src/old.js::legacyWork',
    why: '保留旧修复的因果说明与报错信号。',
    verify: 'node test/approval-gate-smoke.mjs',
    signals: ['OLD_SIGNAL_ERR'],
    keywords: ['旧修复', 'legacyWork'],
  }, { agent: { id: 'ses-1' } })
  setEntryApproval(LAB, oldAdd.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
  // Make the entry old enough (> 90 days) so archiveOldEntries picks it up
  const beforeArch = readFileSync(ledgerFile, 'utf-8')
  const aged = beforeArch.replace(
    new RegExp(`(### ${oldAdd.entryId}[\\s\\S]*?- \\*\\*日期\\*\\*：)\\d{4}-\\d{2}-\\d{2}`),
    '$12025-01-15',
  )
  writeFileSync(ledgerFile, aged, 'utf-8')
  const archRes = new LedgerManager(LAB).archiveOldEntries({ keepRecent: 0, olderThanDays: 90 })
  const srArch = await searchTool.execute({ root: LAB, query: oldAdd.entryId, detail: true })
  const foundArch = srArch.entries?.find((e) => e.id === oldAdd.entryId)
  check(
    '5. archived entry stays searchable with audit fields intact',
    archRes.archived === 1 &&
      Boolean(foundArch) &&
      foundArch.archived === true &&
      Array.isArray(foundArch.signals) &&
      foundArch.signals.includes('OLD_SIGNAL_ERR') &&
      Boolean(foundArch.why),
    JSON.stringify({ archRes, foundArch }),
  )

  // 6. Agent/MCP channel attempting approve/reject is refused
  const deniedApprove = setEntryApproval(LAB, addRes.entryId, 'approve', { channel: 'agent' })
  let cliDeniedOut = ''
  const cliDeniedCode = await runCli(
    ['approve', addRes.entryId, '--root', LAB, '--json'],
    { stdout: (s) => { cliDeniedOut += s }, stderr: () => {}, channel: 'mcp' },
  )
  check(
    '6. agent/mcp channel approve is denied',
    deniedApprove.ok === false && deniedApprove.verdict === 'approval-denied' && cliDeniedCode === 1,
    JSON.stringify({ deniedApprove, cliDeniedOut }),
  )

  // 7. Reject marks approval='rejected' without deleting the entry
  const rejRes = setEntryApproval(LAB, addRes.entryId, 'reject', { channel: 'cli', approvedBy: 'operator:lead' })
  const chkRejected = await checkTool.execute({ root: LAB, paths: ['src/gate.js'] })
  check(
    '7. reject retains entry and fails evidenceGate',
    rejRes.ok === true &&
      rejRes.approval === 'rejected' &&
      chkRejected.evidenceGate?.missing?.some((m) => m.includes('approval=rejected')),
    JSON.stringify({ rejRes, gate: chkRejected.evidenceGate }),
  )

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL APPROVAL GATE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
