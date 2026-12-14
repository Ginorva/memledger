// Smoke test for actor / actorKind / sessionId attribution (12-11 #3).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { buildRecallExportEntries } from '../lib/recall-export.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-actor-attr')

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
  writeFileSync(join(LAB, 'src', 'm.js'), 'export function run() { return 1 }\n', 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const searchTool = registered.get('ledger_search')

  try {
    // 1. Missing exec context sets actorKind='unknown' instead of silently claiming 'agent'
    const rUnknown = await addTool.execute({
      root: LAB,
      title: '无上下文调用记录',
      type: '修复',
      status: '已落地',
      anchor: 'src/m.js::run',
      why: '测试缺失上下文时落为 unknown',
      keywords: ['actorUnknown', 'run'],
    }, {})
    const eUnknown = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === rUnknown.entryId)
    check(
      '1. missing context records actorKind=unknown while keeping authoredBy=agent',
      eUnknown?.actorKind === 'unknown' && eUnknown?.authoredBy === 'agent',
      JSON.stringify(eUnknown),
    )

    // 2. Agent channel with session records actorKind='agent', actor, and sessionId separately
    const rAgent = await addTool.execute({
      root: LAB,
      title: '代理会话归因记录',
      type: '决策',
      status: '已落地',
      anchor: 'src/m.js::run',
      why: '验证代理主体与会话ID分字段保存',
      keywords: ['actorAgent', 'session'],
      force: true,
    }, { agent: { id: 'minimax-lead', session: { id: 'ses-xyz-99' } } })
    const eAgent = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === rAgent.entryId)
    check(
      '2. agent call preserves actorKind=agent, actor, and separate sessionId',
      eAgent?.actorKind === 'agent' && eAgent?.actor === 'minimax-lead' && eAgent?.sessionId === 'ses-xyz-99',
      JSON.stringify(eAgent),
    )

    // 3. Human CLI channel sets actorKind='person'
    const rPerson = await addTool.execute({
      root: LAB,
      title: '人工决策归因记录',
      type: '决策',
      status: '已落地',
      authority: 'operator',
      anchor: 'src/m.js::run',
      why: '验证人工写入落为 person',
      keywords: ['actorPerson', 'operator'],
      force: true,
    }, { channel: 'cli', isByPerson: true, operatorId: 'isay' })
    const ePerson = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === rPerson.entryId)
    check(
      '3. human CLI write sets actorKind=person and actor=operator:isay',
      ePerson?.actorKind === 'person' && ePerson?.actor === 'operator:isay',
      JSON.stringify(ePerson),
    )

    // 4. ledger_search actor filter narrows by actor
    const srActor = await searchTool.execute({ root: LAB, actor: 'isay' })
    check(
      '4. ledger_search actor filter returns matching actor only',
      srActor.entries.length === 1 && srActor.entries[0].id === rPerson.entryId,
      JSON.stringify(srActor.entries),
    )

    // 5. Recall export & approvedSha256 remain consistent
    setEntryApproval(LAB, rPerson.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const appRec = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === rPerson.entryId)
    const exp = buildRecallExportEntries(LAB).find((r) => r.id === rPerson.entryId)
    check(
      '5. recall export includes actorKind/sessionId and approvedSha256 invariant holds',
      exp?.meta?.actorKind === 'person' &&
        appRec?.approvedSha256 === canonicalEntryHash(appRec) &&
        evaluateApproval(appRec).state === 'approved',
    )

    console.log(failures === 0 ? '\nALL ACTOR ATTRIBUTION CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
