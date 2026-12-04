// Smoke test for verifiable positive feedback loop:
//   - Failure-to-Recall post-hit window (`resolvedAfterHint` vs `repeatAfterHint`)
//   - Check advisory behavioral follow-through (`avoidedEdits`, `adoptedChecks`, `overriddenWarnings`)
//   - Contract regression catch & resolution (`contractRegressionsCaught`, `regressionsResolved`)
//   - CLM-friendly JSONL export (`docs/记忆导出.jsonl`)

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleHookPayload } from '../lib/hook-handler.js'
import { statsRegistry } from '../lib/stats.js'
import { writeRecallExport, RECALL_JSONL_RELATIVE } from '../lib/recall-export.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-feedback-loop')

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
  write('src/shelved.js', 'export function oldPlan() { return false }\n')
  write('docs/变更台账.md', `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261201-01 · PowerShell 5.1 不支持 &&

- **日期**：2026-12-01
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **权威**：operator
- **作者**：operator:lead
- **信号**：InvalidEndOfLine, E_PWSH_AMP
- **背景**：pwsh 5.1 使用 && 报错
- **改动**：改用 ;
- **为什么**：Windows 默认 PowerShell 5.1 不支持 &&，请改用分号 ;
- **取舍**：无
- **锚点**：src/shelved.js::oldPlan
- **commit**：abc123
- **验收**：node test/feedback-loop-smoke.mjs
- **关键词**：PowerShell, 分隔符

### CL-20261201-02 · 搁置方案：不要改动 oldPlan

- **日期**：2026-12-01
- **类型**：决策
- **状态**：搁置
- **仓**：本仓
- **权威**：operator
- **作者**：operator:lead
- **背景**：并发模型尚未就绪
- **改动**：无
- **为什么**：并发锁未完成前不要启用此方案
- **取舍**：重启条件：等锁机制稳定
- **锚点**：src/shelved.js::oldPlan
- **commit**：abc124
- **验收**：node test/feedback-loop-smoke.mjs
- **关键词**：搁置, oldPlan

<!-- 条目:END -->
`)

  // 1. Failure-to-Recall push followed by same tool success -> resolvedAfterHint = 1
  const h1 = handleHookPayload({
    session_id: 's1',
    tool_name: 'pwsh',
    cwd: LAB,
    tool_result: { exitCode: 1, stderr: 'ParserError: InvalidEndOfLine E_PWSH_AMP failed' },
  }, { root: LAB, flush: false })
  const h2 = handleHookPayload({
    session_id: 's1',
    tool_name: 'pwsh',
    cwd: LAB,
    tool_result: { exitCode: 0, stdout: 'ok' },
  }, { root: LAB, flush: false })
  const stats = statsRegistry.get(LAB)
  check('1. failure push + subsequent success resolves hint window', h1.pushed === true && h2.pushed === false && stats.feedback.resolvedAfterHint === 1, JSON.stringify(stats.feedback))

  // 2. Failure-to-Recall push followed by SAME failure inside window -> repeatAfterHint = 1
  handleHookPayload({
    session_id: 's2',
    tool_name: 'bash',
    cwd: LAB,
    tool_result: { exitCode: 1, stderr: 'ParserError: InvalidEndOfLine E_PWSH_AMP failed again' },
  }, { root: LAB, flush: false })
  handleHookPayload({
    session_id: 's2',
    tool_name: 'bash',
    cwd: LAB,
    tool_result: { exitCode: 1, stderr: 'ParserError: InvalidEndOfLine E_PWSH_AMP failed again' },
  }, { root: LAB, flush: false })
  check(
    '2. repeated identical error increments repeatAfterHint and noisyEntries',
    stats.feedback.repeatAfterHint === 1 && (stats.feedback.noisyEntries['CL-20261201-01']?.repeatAfterHint ?? 0) === 1,
    JSON.stringify(stats.feedback),
  )

  // 3. Shelved check advisory + 5 non-editing tool steps -> avoidedEdits = 1
  stats.recordCheckAdvisory('src/shelved.js', 'shelved', ['CL-20261201-02'])
  for (let i = 0; i < 5; i += 1) {
    stats.observeToolOutcome({ isError: false, toolName: 'read', writtenPath: 'README.md' })
  }
  check('3. shelved path untouched over window counts avoidedEdits', stats.feedback.avoidedEdits === 1, JSON.stringify(stats.feedback))

  // 4. Shelved check advisory + write on that path -> overriddenWarnings = 1
  stats.recordCheckAdvisory('src/shelved.js', 'shelved', ['CL-20261201-02'])
  stats.observeToolOutcome({ isError: false, toolName: 'edit', writtenPath: 'src/shelved.js' })
  check('4. editing shelved path counts overriddenWarnings', stats.feedback.overriddenWarnings === 1, JSON.stringify(stats.feedback))

  // 5. Check outcome adopted vs force-overridden
  stats.recordCheckOutcome(['CL-20261201-01'], false)
  stats.recordCheckOutcome(['CL-20261201-01'], true)
  check(
    '5. check outcome separates adoptedChecks from overriddenWarnings',
    stats.feedback.adoptedChecks === 1 && stats.feedback.overriddenWarnings === 2,
    JSON.stringify(stats.feedback),
  )

  // 6. Contract regression caught & resolved
  const suiteCases = [{ id: 'C-001', weight: 5 }, { id: 'C-002', weight: 1 }]
  stats.recordSuiteRunOutcome('mem-ledger', { cases: [{ id: 'C-001', ok: false }, { id: 'C-002', ok: true }] }, suiteCases)
  stats.recordSuiteRunOutcome('mem-ledger', { cases: [{ id: 'C-001', ok: true }, { id: 'C-002', ok: true }] }, suiteCases)
  check(
    '6. suite run records regression caught and resolved',
    stats.feedback.contractRegressionsCaught === 1 && stats.feedback.regressionsResolved === 1,
    JSON.stringify(stats.feedback),
  )

  // 7. JSONL export generated cleanly for rg/jq/CLM consumption
  const exp = writeRecallExport(LAB)
  const jsonlPath = join(LAB, RECALL_JSONL_RELATIVE)
  const lines = existsSync(jsonlPath) ? readFileSync(jsonlPath, 'utf-8').trim().split('\n') : []
  const parsed = lines.map((l) => JSON.parse(l))
  check(
    '7. recall export generates CLM-friendly JSONL with approval/authority/signals',
    exp.ok && parsed.length === 2 && parsed[0].authority === 'operator' && parsed[0].approval === 'approved',
    JSON.stringify(parsed),
  )

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL FEEDBACK LOOP CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
