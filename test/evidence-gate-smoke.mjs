// Smoke test for evidenceGate, binding lines, conflict preservation,
// precondition/verify optional fields, and zero-write session recall.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-evidence-gate')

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
  write('src/binding.js', 'export function gateRule() { return true }\n')
  write('src/no-verify.js', 'export function noVerifyFn() { return 1 }\n')
  write('src/conflict.js', 'export function decideRoute() { return "a" }\n')
  write('docs/变更台账.md', `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261101-01 · 锚点已失效的否决记录

- **日期**：2026-11-01
- **类型**：决策
- **状态**：搁置
- **仓**：本仓
- **背景**：旧方案曾否决
- **改动**：无
- **为什么**：原文件已删，需重新核对再做决定。
- **取舍**：重启条件：确认新模块位置
- **锚点**：src/deleted-veto.js::oldFn
- **commit**：abc111
- **验收**：node test/evidence-gate-smoke.mjs
- **关键词**：否决, 失效锚点

### CL-20261101-02 · 缺少验收口径的条目

- **日期**：2026-11-01
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：测试缺验收
- **改动**：测试
- **为什么**：当时没写验收命令
- **取舍**：无
- **锚点**：src/no-verify.js::noVerifyFn
- **commit**：abc222
- **验收**：无
- **关键词**：缺验收, 证据门

### CL-20261101-03 · 人工 binding 否决条目

- **日期**：2026-11-01
- **类型**：决策
- **状态**：已回退
- **仓**：本仓
- **权威**：operator
- **作者**：operator:lead
- **背景**：测试 binding 永不省略
- **改动**：回退了激进缓存
- **为什么**：导致陈旧数据泄漏
- **取舍**：重启条件：有失效广播机制再考虑
- **锚点**：src/binding.js::gateRule
- **commit**：abc333
- **验收**：node test/evidence-gate-smoke.mjs
- **关键词**：binding, 回退缓存

<!-- 条目:END -->
`)

  const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  module.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const checkTool = registered.get('ledger_check')
  const addTool = registered.get('ledger_add')
  const searchTool = registered.get('ledger_search')

  // 1. Dead-anchor veto -> evidenceGate.sufficient === false & missing non-empty
  const c1 = await checkTool.execute({ root: LAB, paths: ['src/deleted-veto.js'] })
  check('1. dead-anchor veto sets sufficient=false', c1.evidenceGate?.sufficient === false && (c1.evidenceGate?.missing?.length ?? 0) > 0, JSON.stringify(c1.evidenceGate))

  // 2. Missing verify -> missing contains 缺少验收口径
  const c2 = await checkTool.execute({ root: LAB, paths: ['src/no-verify.js'] })
  check('2. missing verify flagged in evidenceGate.missing', (c2.evidenceGate?.missing ?? []).some((m) => m.includes('缺少验收口径')), JSON.stringify(c2.evidenceGate))

  // 3. Binding entry MUST still appear on second ledger_check & deliveredInSession stays false
  const c3a = await checkTool.execute({ root: LAB, paths: ['src/binding.js'] })
  const c3b = await checkTool.execute({ root: LAB, paths: ['src/binding.js'] })
  const bEntry2 = c3b.verdicts[0]?.entries?.find((e) => e.id === 'CL-20261101-03')
  check('3a. binding listed in evidenceGate.binding', (c3a.evidenceGate?.binding ?? []).includes('CL-20261101-03'), JSON.stringify(c3a.evidenceGate))
  check('3b. binding still appears on second check with deliveredInSession=false', Boolean(bEntry2) && bEntry2.deliveredInSession === false, JSON.stringify(bEntry2))

  // 4. Two conflicting 决策 entries on same anchor are BOTH preserved with conflict=true
  const d1 = await addTool.execute({
    root: LAB,
    title: '决策 A：采用同步路由',
    type: '决策',
    status: '已落地',
    anchor: 'src/conflict.js::decideRoute',
    why: '同步路由实现简单且可预测。',
    verify: 'node test/evidence-gate-smoke.mjs',
    keywords: ['路由决策', 'decideRoute'],
  })
  const d2 = await addTool.execute({
    root: LAB,
    title: '决策 B：改用异步队列路由',
    type: '决策',
    status: '已落地',
    anchor: 'src/conflict.js::decideRoute',
    why: '异步队列能削峰，避免阻塞主线程。',
    verify: 'node test/evidence-gate-smoke.mjs',
    force: true,
    keywords: ['路由决策', 'decideRoute'],
  })
  check('4a. both conflicting decisions land', d1.ok === true && d2.ok === true && (d2.conflictWith ?? []).includes(d1.entryId), JSON.stringify({ d1, d2 }))
  const c4 = await checkTool.execute({ root: LAB, paths: ['src/conflict.js'] })
  const conflictIds = (c4.verdicts[0]?.entries ?? []).filter((e) => e.conflict).map((e) => e.id)
  check('4b. both conflicting decisions surface with conflict=true', conflictIds.includes(d1.entryId) && conflictIds.includes(d2.entryId), JSON.stringify(c4.verdicts[0]?.entries))
  check('4c. evidenceGate detects contradiction', c4.evidenceGate?.sufficient === false && c4.evidenceGate?.missing?.some((m) => m.includes('矛盾')), JSON.stringify(c4.evidenceGate))

  // 5. ledger_add works both with and without precondition/verify
  const pWith = await addTool.execute({
    root: LAB,
    title: '带 precondition 与 verify 的记录',
    type: '修复',
    status: '已落地',
    anchor: 'src/binding.js::gateRule',
    why: '测试可选前置条件字段。',
    precondition: 'Node >= 20',
    verify: 'node test/evidence-gate-smoke.mjs',
    force: true,
    keywords: ['前置条件', 'gateRule'],
  })
  const pWithout = await addTool.execute({
    root: LAB,
    title: '不带 precondition 的记录',
    type: '修复',
    status: '已落地',
    anchor: 'src/no-verify.js::noVerifyFn',
    why: '测试不带可选字段仍能正常落盘。',
    force: true,
    keywords: ['可选字段', 'noVerifyFn'],
  })
  check('5. add works with and without precondition/verify', pWith.ok === true && pWithout.ok === true)

  // 6. ledger_search zero-write session recall
  const sr = await searchTool.execute({ root: LAB, query: 'binding' }, { agent: { id: 'zero-write-session-x' } })
  check('6. search recalls in zero-write session', sr.ok === true && sr.entries.some((e) => e.id === 'CL-20261101-03'), JSON.stringify(sr))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL EVIDENCE GATE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
