// Smoke test for persisted `adoptedAt` & `ledger_search scope=taken_up` (12-10 #3).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-adopted-scope')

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
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const searchTool = registered.get('ledger_search')
  const checkTool = registered.get('ledger_check')

  try {
    const e1 = await addTool.execute({
      root: LAB,
      title: '已被采纳的决策条目',
      type: '决策',
      status: '已落地',
      anchor: 'src/a.js::a',
      why: '测试采纳落盘与 taken_up 作用域',
      keywords: ['takenUpTok', 'alpha'],
    }, { agent: { id: 'ses-1' } })
    const e2 = await addTool.execute({
      root: LAB,
      title: '未被采纳的决策条目',
      type: '决策',
      status: '已落地',
      anchor: 'src/b.js::b',
      why: '测试未被采纳时不出现在 taken_up',
      keywords: ['takenUpTok', 'beta'],
    }, { agent: { id: 'ses-1' } })

    // Approve e1 before marking adopted, verify approvedSha256 remains valid!
    setEntryApproval(LAB, e1.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const mgr = new LedgerManager(LAB)
    const beforeAdopt = mgr.readPrimaryEntries().find((e) => e.id === e1.entryId)
    const hBefore = canonicalEntryHash(beforeAdopt)

    // 1. Trigger check -> add closure on src/a.js so markEntryAdopted persists adoptedAt
    await checkTool.execute({ root: LAB, paths: ['src/a.js'] })
    await addTool.execute({
      root: LAB,
      title: '在采纳建议后补充验证说明',
      type: '修复',
      status: '已落地',
      anchor: 'src/a.js::a',
      why: '采纳既有建议后继续完善',
      keywords: ['takenUpTok', 'followup'],
      force: false,
      requirement: '',
    }, { agent: { id: 'ses-1' } }).catch(() => {})
    // Also test direct markEntryAdopted
    const markRes = mgr.markEntryAdopted(e1.entryId, ['role:core'])
    const afterAdopt = mgr.readPrimaryEntries().find((e) => e.id === e1.entryId)
    check(
      '1. markEntryAdopted persists adoptedAt & adoptedScope without breaking approvedSha256',
      markRes.ok === true &&
        Boolean(afterAdopt?.adoptedAt) &&
        afterAdopt?.adoptedScope?.includes('role:core') &&
        canonicalEntryHash(afterAdopt) === hBefore &&
        evaluateApproval(afterAdopt).state === 'approved',
      JSON.stringify({ markRes, afterAdopt }),
    )

    // 2. scope='taken_up' returns only entries with adoptedAt
    const srTaken = await searchTool.execute({ root: LAB, query: 'takenUpTok', scope: 'taken_up' })
    check(
      '2. scope=taken_up returns only adopted entries',
      srTaken.entries.some((e) => e.id === e1.entryId) && srTaken.entries.every((e) => e.id !== e2.entryId),
      JSON.stringify(srTaken.entries),
    )

    // 3. Default scope='all' returns both
    const srDefault = await searchTool.execute({ root: LAB, query: 'takenUpTok' })
    check(
      '3. default search returns both adopted and unadopted entries',
      srDefault.entries.some((e) => e.id === e1.entryId) && srDefault.entries.some((e) => e.id === e2.entryId),
    )

    console.log(failures === 0 ? '\nALL ADOPTED SCOPE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
