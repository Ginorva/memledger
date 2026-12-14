// Smoke test for citation tags `[L<n>]` & true adoption recovery via ledger_cite (12-13 #3).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mintCiteTag, parseCiteTags, citeRegistry } from '../lib/citation.js'
import { citeTool } from '../lib/tools/cite.js'
import { statsRegistry } from '../lib/stats.js'
import { canonicalEntryHash } from '../lib/approval.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-citation')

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
  writeFileSync(join(LAB, 'src', 'a.js'), 'export function alpha() { return 1 }\n', 'utf-8')
  writeFileSync(join(LAB, 'src', 'b.js'), 'export function beta() { return 2 }\n', 'utf-8')
  citeRegistry.clear(LAB)

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const searchTool = registered.get('ledger_search')
  const checkTool = registered.get('ledger_check')
  const verifyTool = registered.get('ledger_verify')
  const cite = citeTool()

  try {
    // 1. parseCiteTags respects boundaries (LL1 / BL1 / L1a must NOT match L1)
    const parsed = parseCiteTags('采用 [L1] 与 L2，但忽略 LL1、BL1 和 L1a。')
    check(
      '1. parseCiteTags matches L1/L2 and rejects LL1/BL1/L1a',
      mintCiteTag(0) === 'L1' && parsed.length === 2 && parsed[0] === 'L1' && parsed[1] === 'L2',
      JSON.stringify(parsed),
    )

    const e1 = await addTool.execute({
      root: LAB,
      title: '引用标记第一条',
      type: '决策',
      status: '已落地',
      anchor: 'src/a.js::alpha',
      why: '测试引用信号回收一',
      keywords: ['citeTok', 'alpha'],
    }, { agent: { id: 'ses-1' } })
    const e2 = await addTool.execute({
      root: LAB,
      title: '引用标记第二条',
      type: '决策',
      status: '已落地',
      anchor: 'src/b.js::beta',
      why: '测试引用信号回收二',
      keywords: ['citeTok', 'beta'],
    }, { agent: { id: 'ses-1' } })

    // 2. search & check mint stable session citeTags without modifying ledger entries
    const srDetail = await searchTool.execute({ root: LAB, query: 'citeTok', detail: true })
    const st = statsRegistry.get(LAB)
    const citedBeforeCite = st.searchCited
    check(
      '2. search detail=true increments expanded (searchAdopted) without inflating searchCited',
      srDetail.entries.length === 2 &&
        srDetail.entries[0].citeTag === 'L1' &&
        srDetail.entries[1].citeTag === 'L2' &&
        st.searchAdopted >= 2 &&
        citedBeforeCite === 0,
      JSON.stringify({ citedBeforeCite, expanded: st.searchAdopted, entries: srDetail.entries }),
    )

    // 3. ledger_cite resolves L1 back to entryId & increments searchCited without bumping searchHits
    const hitsBefore = st.searchHits
    const citeRes = await cite.execute({ root: LAB, tags: ['L1', 'L99'] })
    check(
      '3. ledger_cite resolves L1->entryId, reports L99 uncited, increments searchCited without bumping searchHits',
      citeRes.ok === true &&
        citeRes.cited.length === 1 &&
        citeRes.cited[0].entryId === e1.entryId &&
        citeRes.uncited.includes('L99') &&
        st.searchCited === 1 &&
        st.searchHits === hitsBefore,
      JSON.stringify(citeRes),
    )

    // 4. ledger_verify action='cite' also resolves tags
    const vCite = await verifyTool.execute({ root: LAB, action: 'cite', tags: ['L2'] })
    check(
      '4. ledger_verify action=cite resolves L2->entryId',
      vCite.cited.length === 1 && vCite.cited[0].entryId === e2.entryId && st.searchCited === 2,
      JSON.stringify(vCite),
    )

    // 5. ledger_check also carries consistent citeTags
    const chk = await checkTool.execute({ root: LAB, paths: ['src/a.js'] })
    check(
      '5. ledger_check reuses minted citeTag L1 for same entry',
      chk.verdicts[0]?.entries[0]?.citeTag === 'L1' && chk.message.includes('[L1]'),
    )

    // 6. canonicalEntryHash stays untouched (citeTag never enters persisted payload)
    const sample = { id: e1.entryId, title: '引用标记第一条', date: '2026-12-14', type: '决策', status: '已落地', why: 'w', anchor: 'src/a.js::alpha', keywords: ['citeTok', 'alpha'] }
    check('6. canonicalEntryHash unaffected by session citeTag', canonicalEntryHash(sample) === canonicalEntryHash({ ...sample, citeTag: 'L1' }))

    console.log(failures === 0 ? '\nALL CITATION CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    citeRegistry.clear(LAB)
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
