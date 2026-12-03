// Smoke test for Failure-to-Recall (`lib/failure-echo.js`) and strict tool JSON Schema guard.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { looksFailed, stripPathNoise, scoreFailureMatch } from '../lib/failure-echo.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-failure-echo')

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
  write('docs/变更台账.md', `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261128-01 · PowerShell 5.1 不支持 && 连接符

- **日期**：2026-11-28
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **信号**：InvalidEndOfLine, 标记“&&”不是此版本中的有效语句分隔符
- **背景**：pwsh 5.1 用 && 会直接报解析错
- **改动**：改用 ; 分隔
- **为什么**：Windows 默认 PowerShell 5.1 不支持 &&，请改用分号 ;
- **取舍**：无
- **锚点**：scripts/run.ps1
- **commit**：abc123
- **验收**：node test/failure-echo-smoke.mjs
- **关键词**：PowerShell, 分隔符

### CL-20261128-02 · 无 signals 的历史条目

- **日期**：2026-11-28
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：没有配置 signals
- **改动**：测试
- **为什么**：这条没有 signals，不应被 failure-echo 自动推送
- **取舍**：无
- **锚点**：lib/x.js::fn
- **commit**：abc124
- **验收**：无
- **关键词**：InvalidEndOfLine, 空信号

<!-- 条目:END -->
`)

  const listeners = new Map()
  const registered = new Map()
  const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  module.apply({
    effect: (fn) => fn(),
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })

  const postExecHandlers = listeners.get('tools/post-execute') ?? []
  check('tools/post-execute listener registered', postExecHandlers.length === 1)
  const handler = postExecHandlers[0]
  const execBase = { name: 'pwsh', agent: { session: { header: { cwd: LAB } } }, signal: { aborted: false } }

  // 1. Failed tool with matching signals -> note appended
  const resFail = {
    isError: false,
    value: { exitCode: 1, stderr: { text: 'ParserError: InvalidEndOfLine 标记“&&”不是此版本中的有效语句分隔符' } },
    content: [{ type: 'text', text: 'failed command output' }],
  }
  const d1 = await handler(execBase, resFail, async () => ({ kind: 'accept', content: resFail.content }))
  check('1. matching failure appends recall note', d1.kind === 'accept' && d1.content.length === 2 && d1.content[1].text.includes('CL-20261128-01'), JSON.stringify(d1))

  // 5. Same failure signature twice -> pushed only once (dedup)
  const d1Again = await handler(execBase, resFail, async () => ({ kind: 'accept', content: resFail.content }))
  check('5. duplicate failure signature suppressed on second run', d1Again.content.length === 1, JSON.stringify(d1Again))

  // 2. Non-matching failure -> result unchanged byte-for-byte
  const resOther = {
    isError: true,
    error: { message: 'completely unrelated network timeout xyz999' },
    content: [{ type: 'text', text: 'timeout' }],
  }
  const expectedAccept = { kind: 'accept', content: resOther.content }
  const d2 = await handler(execBase, resOther, async () => expectedAccept)
  check('2. non-matching failure leaves decision unchanged', JSON.stringify(d2) === JSON.stringify(expectedAccept), JSON.stringify(d2))

  // 3. exitCode === 0 -> NOT treated as failed even if text mentions [exit code: 1]
  const resZero = {
    isError: false,
    value: { exitCode: 0 },
    content: [{ type: 'text', text: 'grep matched [exit code: 1] InvalidEndOfLine in log' }],
  }
  check('3a. looksFailed returns false when exitCode===0', looksFailed(resZero) === false)
  const d3 = await handler(execBase, resZero, async () => ({ kind: 'accept', content: resZero.content }))
  check('3b. exitCode===0 does not push recall note', d3.content.length === 1, JSON.stringify(d3))

  // 4. aborted signal -> skipped
  const d4 = await handler({ ...execBase, signal: { aborted: true } }, resFail, async () => ({ kind: 'accept', content: resFail.content }))
  check('4. aborted call skips echo', d4.content.length === 1)

  // 6. Empty signals entry does not match
  const mEmpty = scoreFailureMatch({ id: 'CL-20261128-02', title: 'InvalidEndOfLine', signals: [] }, 'InvalidEndOfLine')
  check('6. empty signals entry scores 0', mEmpty.score === 0, JSON.stringify(mEmpty))

  // Extra: path noise stripping & compound token check
  check('stripPathNoise removes Windows drive prefix', !stripPathNoise('D:\\secret\\project\\err.js').includes('D:\\'))

  // 7. Strict JSON Schema validation for all 8 tools (prevents provider Invalid schema errors)
  check('all 8 tools registered', registered.size === 8)
  for (const [name, spec] of registered.entries()) {
    const p = spec.parameters
    const validSchema = p &&
      p.type === 'object' &&
      p.properties && typeof p.properties === 'object' &&
      Array.isArray(p.required) &&
      p.additionalProperties === false
    check(`schema strict JSON check: ${name}`, validSchema, JSON.stringify(p))
  }

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL FAILURE ECHO CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
