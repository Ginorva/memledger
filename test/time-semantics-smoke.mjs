// Smoke test for tri-temporal semantics (`occurredAt`, `effectiveFrom`, `date`) (12-06 #3).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { validateEntry } from '../lib/validator.js'
import { supersessionMap } from '../lib/supersede.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-time-semantics')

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
  writeFileSync(join(LAB, 'src', 't.js'), 'export function tick() { return 1 }\n', 'utf-8')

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
    // 1. occurredAt and effectiveFrom persist & round-trip via markdown
    const r1 = await addTool.execute({
      root: LAB,
      title: '三时间语义持久化验证',
      type: '决策',
      status: '已落地',
      anchor: 'src/t.js::tick',
      why: '记录发生时间与生效时间分离',
      occurredAt: '2026-12-01',
      effectiveFrom: '2026-12-10',
      keywords: ['三时间', 'tick'],
    }, { agent: { id: 'ses-1' } })
    const persisted = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === r1.entryId)
    check(
      '1. occurredAt and effectiveFrom persist across markdown round-trip',
      r1.ok === true && persisted?.occurredAt === '2026-12-01' && persisted?.effectiveFrom === '2026-12-10',
      JSON.stringify(persisted),
    )

    // 2. Invalid effectiveFrom/occurredAt format rejected by validateEntry
    const badDate = validateEntry({
      id: 'CL-20261214-99',
      title: 'bad date',
      date: '2026-12-14',
      type: '决策',
      status: '已落地',
      anchor: 'src/t.js::tick',
      why: '测试日期格式校验',
      effectiveFrom: 'not-a-date',
      keywords: ['a', 'b'],
    })
    check('2. invalid effectiveFrom date rejected by validator', !badDate.valid && badDate.errors.some((e) => e.includes('effectiveFrom')))

    // 3. supersessionMap respects effectiveFrom chronology over raw CL id when explicit
    const sup = supersessionMap([
      { id: 'CL-20261205-01', status: '已落地', anchor: 'src/t.js::tick', effectiveFrom: '2026-12-20', why: 'later effective' },
      { id: 'CL-20261210-01', status: '已落地', anchor: 'src/t.js::tick', effectiveFrom: '2026-12-10', why: 'earlier effective' },
    ])
    check(
      '3. supersessionMap resolves later effectiveFrom as winner',
      sup.get('CL-20261210-01') === 'CL-20261205-01',
      JSON.stringify([...sup.entries()]),
    )

    // 4. search & check surface occurredAt and effectiveFrom
    const sr = await searchTool.execute({ root: LAB, query: '三时间' })
    const ck = await checkTool.execute({ root: LAB, paths: ['src/t.js'] })
    check(
      '4. search & check return occurredAt and effectiveFrom fields',
      sr.entries[0]?.occurredAt === '2026-12-01' &&
        sr.entries[0]?.effectiveFrom === '2026-12-10' &&
        ck.verdicts[0]?.entries[0]?.effectiveFrom === '2026-12-10',
    )

    // 5. approvedSha256 invariant holds with or without time fields
    setEntryApproval(LAB, r1.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const appRec = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === r1.entryId)
    check(
      '5. approvedSha256 invariant holds when occurredAt/effectiveFrom are present',
      appRec?.approvedSha256 === canonicalEntryHash(appRec) && evaluateApproval(appRec).state === 'approved',
    )

    console.log(failures === 0 ? '\nALL TIME SEMANTICS CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
