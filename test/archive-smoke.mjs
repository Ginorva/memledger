// Smoke test for ledger archiving (RQ-20261119-05 / CL-20261119-56).
// Verifies that older settled entries archive into docs/archives/YYYY-MM.md,
// remain searchable via readAllEntries/ledger_search, and never archive live
// negative-memory or operator entries.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-archive')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function makeEntry(id, date, status, extra = '') {
  return `
### ${id} · 归档测试条目 ${id}

- **日期**：${date}
- **类型**：修复
- **状态**：${status}
- **仓**：本仓
${extra}- **背景**：归档测试
- **改动**：归档测试
- **为什么**：测试历史条目切分归档后仍可检索且不丢负向记忆
- **取舍**：无
- **锚点**：lib/mod.js::fn_${id.replace(/-/g, '_')}
- **commit**：deadbee
- **验收**：node test/archive-smoke.mjs
- **关键词**：归档测试, ${id}
`
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'docs'), { recursive: true })
  writeFileSync(join(LAB, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->
${makeEntry('CL-20250101-01', '2025-01-01', '已落地')}
${makeEntry('CL-20250102-01', '2025-01-02', '搁置')}
${makeEntry('CL-20250103-01', '2025-01-03', '已落地', '- **权威**：operator\n')}
${makeEntry('CL-20261201-01', '2026-12-01', '已落地')}
<!-- 条目:END -->
`, 'utf-8')

  const mgr = new LedgerManager(LAB)
  const dry = mgr.archiveOldEntries({ keepRecent: 1, olderThanDays: 90, dryRun: true })
  check('dryRun identifies 1 archivable entry', dry.archived === 1 && dry.remaining === 3, JSON.stringify(dry))

  const res = mgr.archiveOldEntries({ keepRecent: 1, olderThanDays: 90 })
  check('archive moves settled old entry', res.ok && res.archived === 1 && res.remaining === 3, JSON.stringify(res))
  check('archive file created under docs/archives/2025-01.md', existsSync(join(LAB, 'docs', 'archives', '2025-01.md')))

  const primaryIds = mgr.readPrimaryEntries().map((e) => e.id)
  check('primary keeps 搁置, operator, and recent entries', primaryIds.includes('CL-20250102-01') && primaryIds.includes('CL-20250103-01') && primaryIds.includes('CL-20261201-01'), JSON.stringify(primaryIds))
  check('primary no longer has archived entry', !primaryIds.includes('CL-20250101-01'))

  const allIds = mgr.readAllEntries().map((e) => e.id)
  check('readAllEntries still aggregates archived entry', allIds.includes('CL-20250101-01') && allIds.length === 4, JSON.stringify(allIds))

  const hits = mgr.search({ query: 'CL-20250101-01', limit: 5 })
  check('search finds archived entry transparently', hits.some((e) => e.id === 'CL-20250101-01' && e.source === 'archives/2025-01.md'), JSON.stringify(hits))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL ARCHIVE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
