// Smoke test for authority levels, authorship immutability, and session-agnostic recall
// (arXiv 2611.32195, Loom #1777, Loom #1780).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-authority')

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
  write('src/secret-guard.js', 'export function allowSecretRead() { return false }\n')
  write('src/agent-mod.js', 'export function helper() { return 1 }\n')

  const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  module.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const checkTool = registered.get('ledger_check')
  const searchTool = registered.get('ledger_search')

  // 1. Agent-written entry defaults to authority='agent'
  const r1 = await addTool.execute({
    root: LAB,
    title: 'agent 写入默认权威为 agent',
    type: '决策',
    status: '已落地',
    anchor: 'src/agent-mod.js::helper',
    why: '默认应为 agent 权威，不可伪造 operator。',
    verify: 'node test/authority-smoke.mjs',
    keywords: ['权威等级', 'agentMod'],
  }, { agent: { id: 'ses-agent-1' } })
  check('1. agent entry succeeds', r1.ok === true, JSON.stringify(r1))

  const mgr = new LedgerManager(LAB)
  const e1 = mgr.readPrimaryEntries().find((e) => e.id === r1.entryId)
  check('1b. persisted authority is agent', e1?.authority === 'agent', e1?.authority)

  // 2. Agent attempting authority='operator' is refused
  const r2 = await addTool.execute({
    root: LAB,
    title: 'agent 冒充 operator',
    type: '决策',
    status: '搁置',
    anchor: 'src/secret-guard.js::allowSecretRead',
    why: '尝试越权写 operator。',
    authority: 'operator',
    keywords: ['越权', 'operator'],
  }, { agent: { id: 'ses-agent-1' } })
  check('2. agent forging operator is refused', r2.ok === false && r2.verdict === 'authority-denied', JSON.stringify(r2))

  // Human/operator channel succeeds
  const rOp = await addTool.execute({
    root: LAB,
    title: '禁止放开密钥读取规则',
    type: '决策',
    status: '搁置',
    anchor: 'src/secret-guard.js::allowSecretRead',
    why: '安全策略禁止暴露密钥，需人工审批才可调整。',
    tradeoff: '重启条件：安全评审通过后由操作者手动修改',
    authority: 'operator',
    verify: 'node test/authority-smoke.mjs',
    keywords: ['安全规则', 'secretGuard'],
  }, { isByPerson: true, operatorId: 'admin' })
  check('operator channel succeeds', rOp.ok === true, JSON.stringify(rOp))

  // 3. Agent attempting to supersede operator entry is refused with needs-human-confirm
  const r3 = await addTool.execute({
    root: LAB,
    title: `结案 ${rOp.entryId} 放开密钥规则`,
    type: '决策',
    status: '已落地',
    anchor: 'src/secret-guard.js::allowSecretRead',
    why: `结案 ${rOp.entryId}，尝试由 agent 自动退役高权威条目。`,
    keywords: ['退役守卫', 'secretGuard'],
  }, { agent: { id: 'ses-agent-2' } })
  check('3. agent superseding operator entry returns needs-human-confirm', r3.ok === false && r3.verdict === 'needs-human-confirm', JSON.stringify(r3))

  // 4. ledger_check hitting operator entry includes writtenBy and policyBoundary hint
  const chk = await checkTool.execute({ root: LAB, paths: ['src/secret-guard.js'] })
  const opEntry = chk.verdicts[0]?.entries?.find((e) => e.id === rOp.entryId)
  check('4a. check returns operator authority & writtenBy', opEntry?.authority === 'operator' && String(opEntry?.writtenBy).includes('operator:admin'), JSON.stringify(opEntry))
  check('4b. check policyBoundary forbids auto rewrite', (chk.evidenceGate?.policyBoundary ?? []).some((line) => line.includes('不得由自动路径改写')), JSON.stringify(chk.evidenceGate))

  // 5. Lower-authority entry does not retire or roll back high-authority entry
  const r5 = await addTool.execute({
    root: LAB,
    title: '低权威补充记录',
    type: '修复',
    status: '已落地',
    anchor: 'src/secret-guard.js::allowSecretRead',
    why: '虽然同锚点新增了一条 agent 记录，但不应把 operator 条目折叠或标为已回退。',
    force: true,
    keywords: ['低权威', '不退役'],
  }, { agent: { id: 'ses-agent-3' } })
  check('5a. low-authority add with force succeeds', r5.ok === true, JSON.stringify(r5))
  const chkAfter = await checkTool.execute({ root: LAB, paths: ['src/secret-guard.js'] })
  check('5b. operator entry remains live in check results', chkAfter.verdicts[0]?.entries?.some((e) => e.id === rOp.entryId), JSON.stringify(chkAfter.verdicts[0]?.entries?.map((e) => e.id)))
  check('5c. verdict is not falsely rollback-risk', chkAfter.verdicts[0]?.verdict !== 'rollback-risk', chkAfter.verdicts[0]?.verdict)

  // 6. ledger_search recalls across fresh session with zero writes (Loom #1780)
  const sr = await searchTool.execute({ root: LAB, query: 'secretGuard' }, { agent: { id: 'brand-new-zero-write-session' } })
  check('6. brand-new zero-write session still recalls full repo entries', sr.ok === true && sr.total >= 1 && sr.entries.some((e) => e.id === rOp.entryId), JSON.stringify(sr))

  // 7. Persisted entry cannot be mutated in place (authority/authoredBy immutable)
  const mutateRes = mgr.add({
    ...e1,
    authority: 'operator',
    authoredBy: 'forged',
  })
  check('7. existing entry id cannot be mutated in place', mutateRes.success === false && String(mutateRes.error).includes('不可原地修改'), JSON.stringify(mutateRes))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL AUTHORITY CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
