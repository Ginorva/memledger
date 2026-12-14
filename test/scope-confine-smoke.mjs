// Smoke test for cross-context scope confinement (12-08 #1, arXiv 2612.07857).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalEntryHash, evaluateApproval, setEntryApproval } from '../lib/approval.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { scopeKeysOf, scopeIntersects } from '../lib/schema.js'
import { inheritScope } from '../lib/supersede.js'
import { buildRecallExportEntries } from '../lib/recall-export.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-scope-confine')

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
  writeFileSync(join(LAB, 'src', 'auth.js'), 'export function verifyToken() { return true }\n', 'utf-8')
  writeFileSync(join(LAB, 'src', 'legacy.js'), 'export function legacyFn() { return 0 }\n', 'utf-8')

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

  try {
    // Seed a legacy entry without scope
    const legacyAdd = await addTool.execute({
      root: LAB,
      title: '存量无作用域历史决策',
      type: '决策',
      status: '已落地',
      anchor: 'src/legacy.js::legacyFn',
      why: '存量条目在任意作用域下兼容可见',
      keywords: ['存量', 'legacyFn'],
    }, { agent: { id: 'ses-1' } })

    // Add a scoped shelved (veto) entry under scope ['role:billing']
    const scopedVeto = await addTool.execute({
      root: LAB,
      title: '计费域暂缓开启缓存',
      type: '决策',
      status: '搁置',
      anchor: 'src/auth.js::verifyToken',
      why: '仅在计费授权上下文下搁置，避免跨上下文泄露或误否决',
      tradeoff: '计费链路审计完成后重启',
      scope: { role: 'billing', keys: ['role:billing', 'consent:granted'] },
      keywords: ['计费缓存', 'verifyToken'],
    }, { agent: { id: 'ses-billing' }, scopeKeys: ['role:billing', 'consent:granted'] })
    check('setup scoped veto entry succeeded', scopedVeto.ok === true, JSON.stringify(scopedVeto))

    // 1. Disjoint scopeKeys exclude entry completely from search results (before ranking)
    const srOther = await searchTool.execute({
      root: LAB,
      query: '计费缓存',
      scopeKeys: ['role:public-docs'],
    })
    check(
      '1. disjoint scopeKeys exclude entry completely from search result set',
      srOther.found === false && srOther.total === 0 && srOther.scopeFiltered >= 1,
      JSON.stringify(srOther),
    )

    // 3. Negative control: putting scope hint in query/prompt WITHOUT scopeKeys filter leaks the entry!
    const srUnfiltered = await searchTool.execute({
      root: LAB,
      query: '计费缓存 role:public-docs',
    })
    check(
      '3. negative control: prompt-only hint without scopeKeys filter still surfaces the entry',
      srUnfiltered.found === true && srUnfiltered.entries.some((e) => e.id === scopedVeto.entryId),
      JSON.stringify(srUnfiltered),
    )

    // 2. Derived entry inherits parent scope intersection via inheritScope & supersede
    const inhOk = inheritScope({ keys: ['role:billing', 'consent:granted'] }, { keys: ['role:billing'] })
    check(
      '2. inheritScope computes intersection of parent and child keys',
      inhOk.ok && inhOk.scope.keys.length === 1 && inhOk.scope.keys[0] === 'role:billing',
      JSON.stringify(inhOk),
    )

    // 5. Attempting to supersede with wider scope is refused
    const widenAttempt = await addTool.execute({
      root: LAB,
      title: `结案 ${scopedVeto.entryId} 尝试放宽作用域`,
      type: '决策',
      status: '已落地',
      anchor: 'src/auth.js::verifyToken',
      why: '试图把计费域结论放宽到公网域',
      scope: { keys: ['role:billing', 'role:public-docs'] },
      keywords: ['结案', '放宽'],
      force: true,
    }, { agent: { id: 'ses-billing' } })
    check(
      '5. supersede with wider scope keys is refused (scope-widened-denied)',
      widenAttempt.ok === false && widenAttempt.verdict === 'scope-widened-denied',
      JSON.stringify(widenAttempt),
    )

    // 4. Changing scope on an approved entry turns approvedSha256 into stale
    setEntryApproval(LAB, scopedVeto.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const ledgerFile = join(LAB, 'docs', '变更台账.md')
    const beforeTamper = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === scopedVeto.entryId)
    const evalOk = evaluateApproval(beforeTamper)
    const tamperedMd = readFileSync(ledgerFile, 'utf-8').replace('"role:billing","consent:granted"', '"role:billing","role:admin"')
    writeFileSync(ledgerFile, tamperedMd, 'utf-8')
    const afterTamper = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === scopedVeto.entryId)
    const evalStale = evaluateApproval(afterTamper)
    check(
      '4. modifying scope invalidates approvedSha256 (stale)',
      evalOk.state === 'approved' && evalStale.state === 'stale',
      JSON.stringify({ evalOk, evalStale }),
    )

    // 6. Export includes scope and distinguishes unrestricted entries
    const exported = buildRecallExportEntries(LAB)
    const expLegacy = exported.find((r) => r.id === legacyAdd.entryId)
    const expScoped = exported.find((r) => r.id === scopedVeto.entryId)
    check(
      '6. recall export carries scope and marks unrestricted entries explicitly',
      expLegacy?.meta?.scope?.unrestricted === true &&
        Array.isArray(expLegacy?.meta?.scope?.keys) &&
        expLegacy.meta.scope.keys.length === 0 &&
        expScoped?.meta?.scope?.unrestricted === false &&
        expScoped.meta.scope.keys.includes('role:billing'),
      JSON.stringify({ expLegacy: expLegacy?.meta?.scope, expScoped: expScoped?.meta?.scope }),
    )

    // 7. Cross-scope veto (搁置) does not trigger shelved veto in ledger_check
    const chkCrossScope = await checkTool.execute({
      root: LAB,
      paths: ['src/auth.js'],
      scopeKeys: ['role:unrelated'],
    })
    check(
      '7. cross-scope shelved entry does not veto current context in ledger_check',
      chkCrossScope.verdicts[0].verdict === 'unrecorded' && chkCrossScope.scopeFiltered >= 1,
      JSON.stringify(chkCrossScope.verdicts[0]),
    )

    // 8. Legacy entries without scope remain visible under any scopeKeys
    const srLegacy = await searchTool.execute({
      root: LAB,
      query: 'legacyFn',
      scopeKeys: ['role:unrelated'],
    })
    check(
      '8. legacy entries without scope remain visible across contexts',
      srLegacy.found === true &&
        srLegacy.entries.some((e) => e.id === legacyAdd.entryId) &&
        scopeKeysOf(beforeTamper).length === 2 &&
        scopeIntersects({ authority: 'operator', scope: { keys: ['secret'] } }, ['other']) === true,
      JSON.stringify(srLegacy),
    )

    // 9. stats separates delivered hits vs scopeFiltered count
    const st = statsRegistry.get(LAB)
    check(
      '9. stats tracks scopeFiltered separately from searchHits',
      st.scopeFiltered >= 2 && st.searchHits >= 1,
      JSON.stringify({ scopeFiltered: st.scopeFiltered, searchHits: st.searchHits }),
    )

    console.log(failures === 0 ? '\nALL SCOPE CONFINE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
