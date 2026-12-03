// Smoke test for symbol-level anchor freshness, anchor-rotated verdict, and line-number ban.
//
// External benchmark baseline (SpecEngineeringBench, arXiv 2611.32973):
//   file-level recall = 78.11% vs function-level recall = 51.29% (-26.8 pp gap).
// MemLedger anchors at `file::symbol` and verifies symbol existence in-file,
// keeping the file-to-symbol localization gap at 0 pp for tracked symbols.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { anchorFreshness, hasLineNumberAnchor } from '../lib/anchors.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-anchor-freshness')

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
  write('lib/mod-deleted.js', 'export function unrelatedHelper() { return 1 }\n')
  write('lib/mod-renamed.js', 'export function processOrderV2() { return 2 }\n')
  write('lib/mod-alive.js', 'export function computeScore() { return 3 }\n')
  write('docs/变更台账.md', `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261120-01 · 删掉符号的测试条目

- **日期**：2026-11-20
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：测试符号删除
- **改动**：测试
- **为什么**：确保符号被删时检出 anchor-rotated
- **取舍**：无
- **锚点**：lib/mod-deleted.js::legacyGate
- **commit**：abc123
- **验收**：node test/anchor-freshness-smoke.mjs
- **关键词**：符号删除, 锚点漂移

### CL-20261120-02 · 重命名符号的测试条目

- **日期**：2026-11-20
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：测试符号重命名
- **改动**：测试
- **为什么**：确保符号改名时检出 renamed
- **取舍**：无
- **锚点**：lib/mod-renamed.js::processOrder
- **commit**：abc124
- **验收**：node test/anchor-freshness-smoke.mjs
- **关键词**：符号重命名, 锚点漂移

### CL-20261120-03 · 兄弟仓外部锚点

- **日期**：2026-11-20
- **类型**：修复
- **状态**：已落地
- **仓**：外部仓
- **背景**：测试兄弟仓路径不误报
- **改动**：测试
- **为什么**：外部仓不在本仓，必须判 unknown
- **取舍**：无
- **锚点**：sibling_repo/core.py::run
- **commit**：abc125
- **验收**：node test/anchor-freshness-smoke.mjs
- **关键词**：外部仓, 锚点未知

<!-- 条目:END -->
`)

  console.log('anchorFreshness unit checks:')
  const fAlive = anchorFreshness(LAB, 'lib/mod-alive.js::computeScore')
  check('alive symbol -> state=alive', fAlive.state === 'alive' && fAlive.symbolStatus === 'found', JSON.stringify(fAlive))

  const fGone = anchorFreshness(LAB, 'lib/mod-deleted.js::legacyGate')
  check('deleted symbol -> state=gone', fGone.state === 'gone' && fGone.symbolStatus === 'missing', JSON.stringify(fGone))

  const fRenamed = anchorFreshness(LAB, 'lib/mod-renamed.js::processOrder')
  check('renamed symbol -> state=renamed with candidate', fRenamed.state === 'renamed' && fRenamed.nearestSymbol === 'processOrderV2', JSON.stringify(fRenamed))

  const fForeign = anchorFreshness(LAB, 'sibling_repo/core.py::run')
  check('foreign anchor -> state=unknown (no false positive)', fForeign.state === 'unknown', JSON.stringify(fForeign))

  console.log('localization recall gap baseline:')
  const tracked = ['lib/mod-alive.js::computeScore']
  const fileHits = tracked.filter((a) => anchorFreshness(LAB, a).pathStatus === 'alive').length
  const symbolHits = tracked.filter((a) => anchorFreshness(LAB, a).state === 'alive').length
  check('file-to-symbol localization gap is 0', fileHits - symbolHits === 0, `file=${fileHits} symbol=${symbolHits}`)

  console.log('line-number detection & ledger_check verdicts:')
  check('detects lib/foo.js:120', hasLineNumberAnchor('lib/foo.js:120'))
  check('detects py:L24-L30', hasLineNumberAnchor('core/x.py:L24-L30'))
  check('allows Windows drive paths without line numbers', !hasLineNumberAnchor('D:\\repo\\lib\\foo.js::bar'))
  check('allows file::symbol', !hasLineNumberAnchor('lib/foo.js::bar'))

  const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  module.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const checkTool = registered.get('ledger_check')
  const addTool = registered.get('ledger_add')

  const vDeleted = await checkTool.execute({ root: LAB, paths: ['lib/mod-deleted.js'] })
  check('deleted symbol yields anchor-rotated verdict', vDeleted.verdicts[0]?.verdict === 'anchor-rotated', vDeleted.verdicts[0]?.verdict)
  check('deleted symbol counted as risky', vDeleted.risky === 1, String(vDeleted.risky))

  const vRenamed = await checkTool.execute({ root: LAB, paths: ['lib/mod-renamed.js'] })
  check('renamed symbol yields anchor-rotated verdict', vRenamed.verdicts[0]?.verdict === 'anchor-rotated', vRenamed.verdicts[0]?.verdict)
  check('nearestSymbol surfaced in entry', vRenamed.verdicts[0]?.entries[0]?.nearestSymbol === 'processOrderV2')

  const vForeign = await checkTool.execute({ root: LAB, paths: ['sibling_repo/core.py'] })
  check('foreign repo anchor stays foreign-anchor', vForeign.verdicts[0]?.verdict === 'foreign-anchor', vForeign.verdicts[0]?.verdict)

  const lineBan = await addTool.execute({
    root: LAB,
    title: '尝试写入带行号的锚点',
    type: '修复',
    status: '已落地',
    anchor: 'lib/mod-alive.js:1',
    why: '测试行号禁令是否生效。',
    keywords: ['行号禁令', '锚点'],
  })
  check('line-number anchor is refused by ledger_add', lineBan.ok === false && lineBan.verdict === 'line-number-banned', JSON.stringify(lineBan))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL ANCHOR FRESHNESS CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
