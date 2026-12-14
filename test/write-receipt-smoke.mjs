// Smoke test for write receipt & post-write verification (12-14 #1).

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager, pendingPathOf, readPendingRecords, writePendingLine } from '../lib/ledger-manager.js'
import { canonicalEntryHash } from '../lib/approval.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-write-receipt')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function makeEntry(id, why = '验证写入回执与落盘校验') {
  return {
    id,
    title: `测试条目 ${id}`,
    date: '2026-12-14',
    type: '修复',
    status: '已落地',
    repo: '本仓',
    why,
    anchor: 'src/app.js::main',
    keywords: ['写入回执', '落盘校验'],
  }
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'src'), { recursive: true })
  writeFileSync(join(LAB, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const mapTool = registered.get('ledger_map')
  const checkTool = registered.get('ledger_check')

  try {
    // 1. Normal write marks pending landed:true and reconciles cleanly
    const mgr = new LedgerManager(LAB)
    const e1 = makeEntry('CL-20261214-01')
    const h1Before = canonicalEntryHash(e1)
    let pendingExistedBeforeWrite = false
    const res1 = mgr.add(e1, {
      beforeLedgerWrite: () => {
        const rows = readPendingRecords(LAB)
        pendingExistedBeforeWrite = rows.some((r) => r.id === e1.id && r.landed === false)
      },
    })
    const pendingAfter = readPendingRecords(LAB)
    const r1 = pendingAfter.find((r) => r.id === e1.id)
    check(
      '1. normal add marks pending landed:true without deleting receipt',
      res1.success === true && r1 && r1.landed === true && pendingAfter.length === 1,
      JSON.stringify({ res1, pendingAfter }),
    )

    // 3. Pending row landed on disk BEFORE ledger write
    check('3. pending row existed on disk before writeFileSync', pendingExistedBeforeWrite === true)

    // 4. payloadHash matches canonicalEntryHash and pending does not alter approvedSha256
    check(
      '4. pending payloadHash equals canonicalEntryHash and approvedSha256 invariant holds',
      r1?.payloadHash === h1Before && h1Before === canonicalEntryHash(e1),
    )

    // 5. Idempotency: duplicate id does not add second ledger entry or second pending line
    const dupRes = mgr.add(e1)
    const pendingAfterDup = readPendingRecords(LAB)
    const primaryCount = mgr.readPrimaryEntries().filter((e) => e.id === e1.id).length
    check(
      '5. duplicate id produces neither second ledger entry nor second pending row',
      dupRes.success === false && dupRes.duplicateId === true && primaryCount === 1 && pendingAfterDup.length === 1,
      JSON.stringify({ dupRes, pendingCount: pendingAfterDup.length, primaryCount }),
    )

    // 2. Read-only ledger file -> must return WRITE_NOT_LANDED and never return success:true
    const roDir = join(LAB, 'ro-repo')
    mkdirSync(join(roDir, 'src'), { recursive: true })
    writeFileSync(join(roDir, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')
    const roMgr = new LedgerManager(roDir)
    roMgr.initWorkspace([])
    chmodSync(roMgr.ledgerPath, 0o444)
    const roRes = roMgr.add(makeEntry('CL-20261214-02'))
    const roAddToolRes = await addTool.execute({
      root: roDir,
      title: '只读写入失败测试',
      type: '修复',
      status: '已落地',
      anchor: 'src/app.js::main',
      why: '验证只读台账文件绝不返回成功',
      keywords: ['只读', '回执'],
    }, { agent: { id: 'ses-ro' } })
    chmodSync(roMgr.ledgerPath, 0o666)
    check(
      '2. read-only ledger triggers WRITE_NOT_LANDED and ok:false',
      roRes.success === false &&
        roRes.errorCode === 'WRITE_NOT_LANDED' &&
        roAddToolRes.ok === false &&
        roAddToolRes.verdict === 'write-not-landed',
      JSON.stringify({ roRes, roAddToolRes }),
    )

    // 6 & 8. Crash simulation leaves pending on disk and ledger_map reports it
    const crashDir = join(LAB, 'crash-repo')
    mkdirSync(join(crashDir, 'src'), { recursive: true })
    writeFileSync(join(crashDir, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')
    const crashMgr = new LedgerManager(crashDir)
    crashMgr.initWorkspace([])
    const eCrash = makeEntry('CL-20261214-09')
    let crashed = false
    try {
      crashMgr.add(eCrash, {
        beforeLedgerWrite: () => {
          throw new Error('simulated power loss')
        },
      })
    } catch {
      crashed = true
    }
    const mapAfterCrash = await mapTool.execute({ root: crashDir })
    check(
      '6 & 8. crash leaves pending receipt and ledger_map surfaces pending count/ids',
      crashed &&
        existsSync(pendingPathOf(crashDir)) &&
        mapAfterCrash.pending?.count === 1 &&
        mapAfterCrash.pending?.ids?.includes('CL-20261214-09') &&
        mapAfterCrash.message.includes('CL-20261214-09'),
      JSON.stringify(mapAfterCrash.pending),
    )

    // 7. writeRecallExport failure records stats.recallExportFailed and populates warnings
    const exportFailDir = join(LAB, 'export-fail-repo')
    mkdirSync(join(exportFailDir, 'src'), { recursive: true })
    mkdirSync(join(exportFailDir, 'docs', '记忆导出.md'), { recursive: true }) // directory blocks file write
    writeFileSync(join(exportFailDir, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')
    const expFailRes = await addTool.execute({
      root: exportFailDir,
      title: '导出失败留痕验证',
      type: '修复',
      status: '已落地',
      anchor: 'src/app.js::main',
      why: '验证导出失败进入 warnings 与 stats',
      keywords: ['导出失败', '留痕'],
    }, { agent: { id: 'ses-exp' } })
    const expStats = statsRegistry.get(exportFailDir)
    check(
      '7. writeRecallExport failure increments recallExportFailed and adds warnings',
      expFailRes.ok === true &&
        Array.isArray(expFailRes.warnings) &&
        expFailRes.warnings.length > 0 &&
        expStats.recallExportFailed >= 1,
      JSON.stringify({ warnings: expFailRes.warnings, count: expStats.recallExportFailed }),
    )

    // 9. ledger_check preserves 7 verdicts and reports pendingWrites
    const chkCrash = await checkTool.execute({ root: crashDir, paths: ['src/app.js'] })
    check(
      '9. ledger_check keeps standard verdicts and attaches pendingWrites',
      chkCrash.ok === true &&
        chkCrash.verdicts[0].verdict === 'unrecorded' &&
        chkCrash.pendingWrites === 1,
      JSON.stringify({ verdict: chkCrash.verdicts[0].verdict, pendingWrites: chkCrash.pendingWrites }),
    )

    console.log(failures === 0 ? '\nALL WRITE RECEIPT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    try { chmodSync(join(LAB, 'ro-repo', 'docs', '变更台账.md'), 0o666) } catch { /* ignore */ }
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
