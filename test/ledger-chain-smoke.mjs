// Smoke test for sidecar group-level integrity chain & replay verifier (12-10 #2 / 12-08 #3).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { chainPathOf, computeChainHead, readChainRecords, verifyChain } from '../lib/ledger-chain.js'
import { canonicalEntryHash, setEntryApproval } from '../lib/approval.js'
import { buildRecallExportEntries } from '../lib/recall-export.js'
import { writeMachineVerified } from '../lib/machine-verify.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-ledger-chain')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'src'), { recursive: true })
  writeFileSync(join(LAB, 'src', 'a.js'), 'export function a() { return 1 }\n', 'utf-8')
  writeFileSync(join(LAB, 'src', 'b.js'), 'export function b() { return 2 }\n', 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  const handlers = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => {
      if (name === 'tools') return { register: (spec) => { registered.set(spec.name, spec); return () => {} } }
      if (name === 'webServer') return { register: (spec) => { handlers.set(spec.path, spec.handler); return () => {} } }
      return undefined
    },
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const verifyTool = registered.get('ledger_verify')

  try {
    const r1 = await addTool.execute({
      root: LAB,
      title: '链测试条目一',
      type: '决策',
      status: '已落地',
      anchor: 'src/a.js::a',
      why: '建立第一条链记录',
      keywords: ['chainGroupA', 'alpha'],
    }, { agent: { id: 'ses-1' } })
    const r2 = await addTool.execute({
      root: LAB,
      title: '链测试条目二',
      type: '修复',
      status: '已落地',
      anchor: 'src/b.js::b',
      why: '建立第二条链记录并与条目一共享关键词组',
      keywords: ['chainGroupA', 'beta'],
    }, { agent: { id: 'ses-1' } })
    check('setup two chained entries', r1.ok && r2.ok)

    // 1. Sidecar chain file written & replay passes
    const replayOk = await verifyTool.execute({ root: LAB, action: 'replay' })
    const chainRows = readChainRecords(LAB)
    check(
      '1. sidecar chain written & ledger_verify action=replay passes',
      existsSync(chainPathOf(LAB)) && chainRows?.length === 2 && replayOk.ok === true && replayOk.readonly === true,
      JSON.stringify({ replayOk, len: chainRows?.length }),
    )

    // 2. Recall export carries chainOk=true and chainHead
    const expOk = buildRecallExportEntries(LAB)
    check(
      '2. recall-export exposes chainOk and chainHead',
      expOk.length === 2 && expOk[0].meta.chainOk === true && expOk[0].meta.chainHead === replayOk.chainIntegrity.head,
    )

    // 3. /api/memledger/status exposes chainIntegrity
    const statusHandler = handlers.get('/api/memledger/status')
    let statusBody = ''
    await statusHandler({ url: `/api/memledger/status?root=${encodeURIComponent(LAB)}` }, { writeHead() {}, end(t) { statusBody = t } })
    const statusJson = JSON.parse(statusBody)
    check('3. /api/memledger/status exposes chainIntegrity', statusJson.chainIntegrity?.ok === true && Boolean(statusJson.chainIntegrity?.head))

    // 4. Missing sidecar chain fails closed for non-empty ledger
    const noChainRes = verifyChain(new LedgerManager(LAB).readPrimaryEntries(), null)
    check('4. missing chain file fails closed', noChainRes.ok === false && noChainRes.brokenReason === 'missing-chain-head')

    // 5. Tampering entry #1 AND forging its approvedSha256 STILL breaks the chain and names affectedGroup
    setEntryApproval(LAB, r1.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const ledgerPath = join(LAB, 'docs', '变更台账.md')
    const rawMd = readFileSync(ledgerPath, 'utf-8')
    const tamperedMd = rawMd.replace('建立第一条链记录', '恶意篡改后的原因')
    writeFileSync(ledgerPath, tamperedMd, 'utf-8')
    const entriesAfterTamper = new LedgerManager(LAB).readPrimaryEntries()
    const newHashForE1 = canonicalEntryHash(entriesAfterTamper[0])
    writeFileSync(
      ledgerPath,
      tamperedMd.replace(entriesAfterTamper[0].approvedSha256, newHashForE1),
      'utf-8',
    )
    const replayTampered = await verifyTool.execute({ root: LAB, action: 'replay' })
    check(
      '5. tampering entry + forging approvedSha256 still fails chain replay and surfaces affectedGroup',
      replayTampered.ok === false &&
        replayTampered.chainIntegrity?.brokenAt === 0 &&
        replayTampered.affectedGroup.includes(r1.entryId) &&
        replayTampered.affectedGroup.includes(r2.entryId),
      JSON.stringify(replayTampered),
    )

    // 6. computeChainHead matches verified chain head when entries are untouched
    const cleanHead = computeChainHead(entriesAfterTamper)
    const replayClean = verifyChain(entriesAfterTamper, cleanHead.rows)
    check('6. computeChainHead produces verifiable chain rows', replayClean.ok === true && replayClean.head === cleanHead.head)

    // 7. Guaranteed entry with failing/stale approval fails replay even if chain matches
    const e1Broken = { ...entriesAfterTamper[0], contract: 'guaranteed', approval: 'rejected' }
    const mgrCheck = new LedgerManager(LAB)
    writeFileSync(
      ledgerPath,
      readFileSync(ledgerPath, 'utf-8').replace('- **批准**：approved', '- **批准**：rejected').replace('- **契约**：best-effort', ''),
      'utf-8',
    )
    // Add explicit contract: guaranteed to entry 1 and recompute chain to isolate approval check
    const rawWithContract = readFileSync(ledgerPath, 'utf-8').replace('- **类型**：决策', '- **类型**：决策\n- **契约**：guaranteed')
    writeFileSync(ledgerPath, rawWithContract, 'utf-8')
    const entriesContract = mgrCheck.readPrimaryEntries()
    const freshChain = computeChainHead(entriesContract).rows
    writeFileSync(chainPathOf(LAB), freshChain.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8')
    const replayRejected = await verifyTool.execute({ root: LAB, action: 'replay' })
    check(
      '7. guaranteed entry with rejected approval fails replayIssues',
      replayRejected.ok === false && replayRejected.replayIssues.some((i) => i.includes('批准状态异常')),
      JSON.stringify(replayRejected),
    )

    // 8. Truncated/deleted entry detected by verifyChain
    const deletedRes = verifyChain(entriesContract.slice(1), freshChain)
    check('8. deleting an entry from ledger is caught by verifyChain', deletedRes.ok === false)

    // 9. Machine-verified entry tampered after verification is caught by replay even if chain is re-sealed
    const e2 = entriesContract[1]
    writeMachineVerified(LAB, e2, { verifiedBy: 'suite', evidence: 'smoke pass' })
    const tamperedE2Md = readFileSync(ledgerPath, 'utf-8').replace('建立第二条链记录并与条目一共享关键词组', '机器验签后被暗改')
    writeFileSync(ledgerPath, tamperedE2Md, 'utf-8')
    const reSealedChain = computeChainHead(new LedgerManager(LAB).readPrimaryEntries()).rows
    writeFileSync(chainPathOf(LAB), reSealedChain.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8')
    const replayMvTamper = await verifyTool.execute({ root: LAB, action: 'replay' })
    check(
      '9. machine-verified entry tampered after signing is caught by replayIssues',
      replayMvTamper.ok === false && replayMvTamper.replayIssues.some((i) => i.includes(e2.id) && i.includes('机器验签')),
      JSON.stringify(replayMvTamper),
    )

    // 10. Pre-chain legacy entries before chain genesis still verify the chained suffix
    const legacyEntry = {
      id: 'CL-20261028-01',
      title: '链前历史条目',
      date: '2026-10-28',
      type: '决策',
      status: '已落地',
      repo: '本仓',
      why: 'v0.4.0 之前已存在',
      anchor: 'src/a.js::a',
      keywords: ['legacy'],
    }
    const withLegacy = [legacyEntry, ...entriesContract]
    const legacyChainRes = verifyChain(withLegacy, freshChain)
    check(
      '10. pre-chain legacy prefix aligns to chain genesis and verifies chained entries',
      legacyChainRes.ok === true && legacyChainRes.legacyPrefixCount === 1 && legacyChainRes.chainedCount === 2,
      JSON.stringify(legacyChainRes),
    )

    // 11. Prepending a newer/forged entry before chain genesis is still rejected
    const forgedPrefix = [
      { ...legacyEntry, id: 'CL-20261231-99', date: '2026-12-31' },
      ...entriesContract,
    ]
    const forgedRes = verifyChain(forgedPrefix, freshChain)
    check(
      '11. prepending a newer/forged entry before chain genesis fails closed',
      forgedRes.ok === false && forgedRes.brokenReason === 'entry-sequence-mismatch',
      JSON.stringify(forgedRes),
    )

    console.log(failures === 0 ? '\nALL LEDGER CHAIN CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
