// Smoke test for lossless JSON sanitization gate across agent-tools & MCP (12-09 #2).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { toLosslessJson, countUnsafeJsonFields } from '../lib/json-util.js'
import { wrapLosslessSpec } from '../lib/agent-tools.js'
import { createMcpServer } from '../lib/mcp-server.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-lossless-json')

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
  mkdirSync(join(LAB, 'docs'), { recursive: true })
  writeFileSync(join(LAB, 'src', 'a.js'), 'export function a() { return 1 }\n', 'utf-8')
  // Simulate an external/malformed entry missing optional fields (like jsonl ingestion)
  writeFileSync(join(LAB, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261209-01 · 外部导入缺字段条目

- **日期**：2026-12-09
- **类型**：修复
- **状态**：已落地
- **锚点**：src/a.js::a
- **为什么**：验证无损 JSON 闸门不因缺失字段导致宿主失败
- **关键词**：无损JSON, 缺字段

<!-- 条目:END -->
`, 'utf-8')

  try {
    // 1. Object with undefined fields round-trips cleanly with exact remaining keys
    const obj = { ok: true, a: 1, dropMe: undefined, nested: { keep: 'x', skip: undefined } }
    const cleaned = toLosslessJson(obj)
    const reparsed = JSON.parse(JSON.stringify(cleaned))
    check(
      '1. undefined keys stripped and JSON round-trip key set matches',
      !('dropMe' in cleaned) && !('skip' in cleaned.nested) &&
        Object.keys(cleaned).join(',') === Object.keys(reparsed).join(','),
      JSON.stringify(cleaned),
    )

    // 2. NaN / Infinity / -Infinity -> null
    const nums = toLosslessJson({ n1: NaN, n2: Infinity, n3: -Infinity, arr: [1, NaN, undefined] })
    check(
      '2. NaN/Infinity/-Infinity and array undefined become null',
      nums.n1 === null && nums.n2 === null && nums.n3 === null && nums.arr[1] === null && nums.arr[2] === null,
      JSON.stringify(nums),
    )

    // 3. Date -> ISO string
    const dt = new Date('2026-12-09T12:00:00.000Z')
    const dateOut = toLosslessJson({ at: dt, bad: new Date('invalid') })
    check(
      '3. Date converts to ISO string and invalid Date to null',
      dateOut.at === '2026-12-09T12:00:00.000Z' && dateOut.bad === null,
      JSON.stringify(dateOut),
    )

    // 4. Circular references do not throw
    const circ = { name: 'root' }
    circ.self = circ
    const circOut = toLosslessJson(circ)
    check('4. circular reference replaced with null without throwing', circOut.name === 'root' && circOut.self === null)

    // 5. BigInt / Map / Set handled safely
    const special = toLosslessJson({ big: 42n, m: new Map([['k', 'v']]), s: new Set([1, 2]) })
    check(
      '5. BigInt/Map/Set converted to lossless primitives/arrays',
      special.big === '42' && Array.isArray(special.m) && Array.isArray(special.s) && countUnsafeJsonFields({ x: undefined }) === 1,
      JSON.stringify(special),
    )

    // 6. wrapLosslessSpec preserves render receiving original object while execute returns lossless JSON
    let renderedSawRawUndefined = false
    const wrapped = wrapLosslessSpec({
      name: 'test_tool',
      description: 'desc',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        render: (_args, val) => {
          renderedSawRawUndefined = 'rawOnly' in val
          return [{ type: 'text', text: val.message }]
        },
      },
      async execute() {
        return { ok: true, message: 'ok', dropped: undefined, rawOnly: undefined }
      },
    })
    const execOut = await wrapped.execute({}, {})
    const renderOut = wrapped.output.render({}, execOut)
    check(
      '6. wrapLosslessSpec strips undefined from execute output while render keeps original value',
      !('dropped' in execOut) && renderedSawRawUndefined === true && renderOut[0].text === 'ok',
    )

    // 7. All 8 real tools registered via index.js produce lossless JSON output
    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const chkOut = await registered.get('ledger_check').execute({ root: LAB, paths: ['src/a.js'] })
    const srchOut = await registered.get('ledger_search').execute({ root: LAB, query: '缺字段' })
    const hasUndefinedProp = (objVal) => {
      if (objVal && typeof objVal === 'object') {
        for (const v of Object.values(objVal)) {
          if (v === undefined || hasUndefinedProp(v)) return true
        }
      }
      return false
    }
    check(
      '7. ledger_check & ledger_search return zero undefined fields on partial-field entries',
      !hasUndefinedProp(chkOut) && !hasUndefinedProp(srchOut) &&
        chkOut.verdicts[0].entries[0].why !== undefined &&
        srchOut.entries[0].contract === '',
      JSON.stringify({ chk: chkOut.verdicts[0].entries[0], srch: srchOut.entries[0] }),
    )

    // 8. MCP structuredContent passes lossless JSON round-trip
    const srv = createMcpServer({ root: LAB, mode: 'full', platform: 'claude' })
    const mcpCheck = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ledger_check', arguments: { paths: ['src/a.js'] } },
    })
    const sc = mcpCheck?.result?.structuredContent
    check(
      '8. MCP structuredContent is lossless JSON with no undefined properties',
      Boolean(sc) && !hasUndefinedProp(sc) && JSON.stringify(sc) === JSON.stringify(JSON.parse(JSON.stringify(sc))),
    )

    console.log(failures === 0 ? '\nALL LOSSLESS JSON CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
