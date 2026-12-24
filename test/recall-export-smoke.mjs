// Smoke test for recall-export (`lib/recall-export.js` and GET /api/memledger/recall-export).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeRecallExport, RECALL_EXPORT_RELATIVE, RECALL_JSONL_RELATIVE } from '../lib/recall-export.js'
import { writeMachineVerified } from '../lib/machine-verify.js'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-recall-export')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'docs'), { recursive: true })
  writeFileSync(join(LAB, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261129-01 · 导出不含行号测试

- **日期**：2026-11-29
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **权威**：operator
- **契约**：guaranteed
- **信号**：ECONNREFUSED
- **背景**：测试导出
- **改动**：测试
- **为什么**：旧记录里如果带了行号，导出时也要剥除。
- **取舍**：无
- **锚点**：lib/foo.js:42::bar
- **commit**：deadbee
- **验收**：node test/recall-export-smoke.mjs
- **关键词**：召回导出, 剥行号

<!-- 条目:END -->
`, 'utf-8')

  const exp = writeRecallExport(LAB)
  check('writeRecallExport writes docs/记忆导出.md', exp.ok && existsSync(join(LAB, RECALL_EXPORT_RELATIVE)))
  const md = readFileSync(join(LAB, RECALL_EXPORT_RELATIVE), 'utf-8')
  check('markdown uses ## heading per entry', md.includes('## CL-20261129-01 · 导出不含行号测试'))
  check('markdown strips :42 line number from anchor', md.includes('anchor: lib/foo.js::bar') && !md.includes('lib/foo.js:42'))

  // Machine-verified entry promotes evidenceGrade to E3 in recall-export (instead of E0)
  const mgrEntries = new LedgerManager(LAB).readPrimaryEntries()
  writeMachineVerified(LAB, mgrEntries[0], { verifiedBy: 'suite', evidence: 'smoke E3' })
  writeRecallExport(LAB)
  const mdWithE3 = readFileSync(join(LAB, RECALL_EXPORT_RELATIVE), 'utf-8')
  const jsonlWithE3 = readFileSync(join(LAB, RECALL_JSONL_RELATIVE), 'utf-8')
  check('markdown includes evidenceGrade: E3 for suite-verified entry', mdWithE3.includes('- evidenceGrade: E3'), mdWithE3)
  check('jsonl includes evidenceGrade: E3 and text field for suite-verified entry', jsonlWithE3.includes('"evidenceGrade":"E3"') && jsonlWithE3.includes('"text":'), jsonlWithE3)

  // Route test
  const routes = new Map()
  const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  module.apply({
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(),
    get: (name) => {
      if (name === 'tools') return { register: () => () => {} }
      if (name === 'webServer') return { register: (r) => { routes.set(r.path, r.handler); return () => {} } }
      return undefined
    },
    logger: () => ({ warn: () => {} }),
  })

  const recallHandler = routes.get('/api/memledger/recall-export')
  check('GET /api/memledger/recall-export route mounted', typeof recallHandler === 'function')
  let payload = null
  await recallHandler(
    { url: `/api/memledger/recall-export?root=${encodeURIComponent(LAB)}` },
    {
      writeHead: () => {},
      end: (text) => { payload = JSON.parse(text) },
    },
  )
  check('route returns { ok: true, entries } with { id, text, meta }', payload?.ok === true && payload?.entries?.length === 1 && payload.entries[0].meta?.authority === 'operator' && payload.entries[0].meta?.evidenceGrade === 'E3', JSON.stringify(payload))

  const autopsyHandler = routes.get('/api/memledger/autopsy')
  check('GET /api/memledger/autopsy route mounted', typeof autopsyHandler === 'function')
  let autopsyPayload = null
  await autopsyHandler(
    { url: `/api/memledger/autopsy?root=${encodeURIComponent(ROOT)}&days=30&top=3` },
    {
      writeHead: () => {},
      end: (text) => { autopsyPayload = JSON.parse(text) },
    },
  )
  check('autopsy route returns git report cleanly', autopsyPayload && typeof autopsyPayload.commitsScanned === 'number' && Array.isArray(autopsyPayload.hotspots), JSON.stringify(autopsyPayload))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL RECALL EXPORT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
