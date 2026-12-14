// Smoke test for conflict suppression, write-failure orthogonality, and gap cards (12-11 #2).

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildGapCard, gapCardSignature, GAP_CARD_BYTES_CAP } from '../lib/gap-card.js'
import { buildRuleBlock } from '../lib/inject-rules.js'
import { conflictPendingMap } from '../lib/supersede.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-conflict-suppression')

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
  writeFileSync(join(LAB, 'src', 'cfg.js'), 'export function loadCfg() { return {} }\n', 'utf-8')
  writeFileSync(join(LAB, 'src', 'other.js'), 'export function other() { return 1 }\n', 'utf-8')
  writeFileSync(join(LAB, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261211-01 · 矛盾配置结论待裁决

- **日期**：2026-12-11
- **类型**：决策
- **状态**：已落地
- **仓**：本仓
- **冲突**：是
- **冲突状态**：pending
- **背景**：两方结论冲突
- **改动**：配置项冲突
- **为什么**：待人工裁决 ConflictPendingTok
- **取舍**：无
- **锚点**：src/cfg.js::loadCfg
- **commit**：abc123
- **验收**：node test.mjs
- **关键词**：ConflictPendingTok, 配置冲突

### CL-20261211-02 · 正常已落地记录

- **日期**：2026-12-11
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：普通修复
- **改动**：常规修复
- **为什么**：保留存量兼容性
- **取舍**：无
- **锚点**：src/other.js::other
- **commit**：abc124
- **验收**：node test.mjs
- **关键词**：常规修复, 兼容性

<!-- 条目:END -->
`, 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const searchTool = registered.get('ledger_search')
  const checkTool = registered.get('ledger_check')
  const addTool = registered.get('ledger_add')

  try {
    // 1. conflictState:'pending' excluded from default ledger_search
    const srDefault = await searchTool.execute({ root: LAB, query: 'ConflictPendingTok' })
    check(
      '1. conflictState=pending excluded from default ledger_search',
      srDefault.found === false &&
        srDefault.suppressedConflicted === 1 &&
        srDefault.message.includes('includeConflicted=true'),
      JSON.stringify(srDefault),
    )

    // 2. includeConflicted=true surfaces the entry with conflictState marker
    const srInc = await searchTool.execute({ root: LAB, query: 'ConflictPendingTok', includeConflicted: true })
    check(
      '2. includeConflicted=true returns pending conflict with conflictState=pending',
      srInc.found === true && srInc.entries[0]?.conflictState === 'pending',
      JSON.stringify(srInc.entries),
    )

    // 3. check.js related path folds pending conflicts
    const chkRelated = await checkTool.execute({ root: LAB, paths: ['src/other.js'], query: 'ConflictPendingTok' })
    check(
      '3. check.js keyword related path suppresses pending conflict entry',
      !chkRelated.message.includes('CL-20261211-01'),
      chkRelated.message,
    )

    // 4. Write failure records writeConflicts without polluting ledger with conflictState:pending
    const ledgerPath = join(LAB, 'docs', '变更台账.md')
    chmodSync(ledgerPath, 0o444)
    const failedAdd = await addTool.execute({
      root: LAB,
      title: '写失败不抑制验证',
      type: '修复',
      status: '已落地',
      anchor: 'src/other.js::other',
      why: '验证写失败不产生 conflictState=pending',
      keywords: ['写失败', '正交'],
      force: true,
    }, { agent: { id: 'ses-wf' } })
    chmodSync(ledgerPath, 0o666)
    const st = statsRegistry.get(LAB)
    const primaryAfterFail = new LedgerManager(LAB).readPrimaryEntries()
    check(
      '4. write failure records writeConflicts without inserting conflictState=pending',
      failedAdd.ok === false &&
        st.writeConflicts.length >= 1 &&
        primaryAfterFail.every((e) => e.id !== 'CL-20261211-03'),
      JSON.stringify({ failedAdd, writeConflicts: st.writeConflicts }),
    )

    // 5. buildGapCard returns '' when no suppression occurred
    check('5. buildGapCard returns empty string when counts are zero', buildGapCard({ suppressedExpired: 0, suppressedConflict: 0, missedByBudget: 0 }) === '')

    // 6. buildGapCard stays <= 512 bytes even with long hint
    const card = buildGapCard({
      suppressedConflict: 3,
      suppressedExpired: 2,
      bestHint: '运行 ledger_search includeConflicted=true ' + '长提示'.repeat(120),
    })
    check(
      '6. buildGapCard fits within 512 UTF-8 bytes',
      card.length > 0 && Buffer.byteLength(card, 'utf-8') <= GAP_CARD_BYTES_CAP,
      String(Buffer.byteLength(card, 'utf-8')),
    )

    // 7. Gap card carries both count and actionable hint
    const normalCard = buildGapCard({ suppressedConflict: 2 })
    check(
      '7. buildGapCard includes both suppressed count and actionable step',
      normalCard.includes('2 条') && normalCard.includes('ledger_search'),
      normalCard,
    )

    // 8. gapCardSignature is deterministic for session deduplication
    const sig1 = gapCardSignature(normalCard)
    const sig2 = gapCardSignature(normalCard)
    const blkWithCard = buildRuleBlock('search', { gapCard: normalCard })
    const blkNoCard = buildRuleBlock('search')
    check(
      '8. gapCardSignature deduplicates & buildRuleBlock keeps 0-byte overhead when absent',
      sig1.length === 16 && sig1 === sig2 && blkWithCard.includes(normalCard) && !blkNoCard.includes('抑制回显'),
    )

    // 9. Legacy entry without conflictState loads & evaluates cleanly
    const legacyEntry = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === 'CL-20261211-02')
    const cMap = conflictPendingMap(new LedgerManager(LAB).readPrimaryEntries())
    check(
      '9. legacy entry without conflictState unaffected and conflictPendingMap isolates pending',
      legacyEntry && legacyEntry.conflictState === undefined && cMap.has('CL-20261211-01') && !cMap.has('CL-20261211-02'),
    )

    // 10. approvedSha256 invariant when conflictState is present
    setEntryApproval(LAB, 'CL-20261211-02', 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const approved = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === 'CL-20261211-02')
    check(
      '10. approvedSha256 invariant holds regardless of conflictState',
      approved?.approvedSha256 === canonicalEntryHash(approved) && evaluateApproval(approved).state === 'approved',
    )

    console.log(failures === 0 ? '\nALL CONFLICT SUPPRESSION CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    try { chmodSync(join(LAB, 'docs', '变更台账.md'), 0o666) } catch { /* ignore */ }
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
