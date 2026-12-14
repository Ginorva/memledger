// Smoke test for glob/dir scope matching, scope-fallback recall, and actionable cue lint (12-06 #1).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scopeOf, pathInScope } from '../lib/anchors.js'
import { buildRuleBlock } from '../lib/inject-rules.js'
import { lintRuleBlock } from '../lib/rule-lint.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-recall-scope')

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
  mkdirSync(join(LAB, 'lib'), { recursive: true })
  writeFileSync(join(LAB, 'lib', 'inject-rules.js'), 'export function buildRuleBlock() { return "" }\n', 'utf-8')
  writeFileSync(join(LAB, 'lib', 'other.js'), 'export function helper() { return 1 }\n', 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const checkTool = registered.get('ledger_check')

  try {
    const added = await addTool.execute({
      root: LAB,
      title: 'HTTP 客户端统一使用 httpx',
      type: '决策',
      status: '已落地',
      anchor: 'lib/inject-rules.js::buildRuleBlock',
      why: '所有外部请求统一使用 httpx 以便重试与超时管控',
      keywords: ['httpx', 'HTTP客户端'],
    }, { agent: { id: 'ses-1' } })
    check('setup entry added', added.ok === true, JSON.stringify(added))

    // 1. paths:['lib/**/*.js'] hits entry anchored at lib/inject-rules.js
    const chkGlob = await checkTool.execute({ root: LAB, paths: ['lib/**/*.js'] })
    check(
      '1. glob path lib/**/*.js matches lib/inject-rules.js',
      scopeOf('lib/**/*.js') === 'lib/' &&
        pathInScope('lib/inject-rules.js', 'lib/**/*.js') &&
        chkGlob.verdicts[0]?.verdict === 'already-done' &&
        chkGlob.verdicts[0]?.entries?.some((e) => e.id === added.entryId),
      JSON.stringify(chkGlob.verdicts[0]),
    )

    // 2. paths:['lib/'] hits the same entry
    const chkDir = await checkTool.execute({ root: LAB, paths: ['lib/'] })
    check(
      '2. dir path lib/ matches lib/inject-rules.js',
      scopeOf('lib/') === 'lib/' &&
        chkDir.verdicts[0]?.entries?.some((e) => e.id === added.entryId),
      JSON.stringify(chkDir.verdicts[0]),
    )

    // 3. Exact path paths:['lib/inject-rules.js'] still matches without regression
    const chkExact = await checkTool.execute({ root: LAB, paths: ['lib/inject-rules.js'] })
    check(
      '3. exact file path still hits entry cleanly',
      chkExact.verdicts[0]?.verdict === 'already-done' &&
        chkExact.verdicts[0]?.entries?.some((e) => e.id === added.entryId),
    )

    // 4. Query miss triggers scope-fallback when path scope contains candidate
    const chkFallback = await checkTool.execute({
      root: LAB,
      paths: ['lib/other.js'],
      query: 'export_unrelated_xyz',
    })
    check(
      '4. query miss triggers recallMode=scope-fallback with directory scope candidate',
      chkFallback.recallMode === 'scope-fallback' &&
        chkFallback.fallbackUsed === true &&
        chkFallback.message.includes('按路径作用域回退召回'),
      JSON.stringify({ recallMode: chkFallback.recallMode, fallbackUsed: chkFallback.fallbackUsed, msg: chkFallback.message }),
    )

    // 5. Query hit sets recallMode === 'query'
    const chkQueryHit = await checkTool.execute({
      root: LAB,
      paths: ['lib/other.js'],
      query: 'httpx',
    })
    check(
      '5. query hit sets recallMode=query and fallbackUsed=false',
      chkQueryHit.recallMode === 'query' && chkQueryHit.fallbackUsed === false,
      JSON.stringify({ recallMode: chkQueryHit.recallMode, fallbackUsed: chkQueryHit.fallbackUsed }),
    )

    // 6. cue-not-actionable rejects vague cue and accepts official narrow cue
    const vague = lintRuleBlock('2. **查重**：改代码前调 `ledger_check`。', { variant: 'search' })
    const officialSearch = buildRuleBlock('search')
    const officialLint = lintRuleBlock(officialSearch, { variant: 'search' })
    check(
      '6. cue-not-actionable catches vague cue and passes official narrow cue',
      !vague.ok &&
        vague.violations.some((v) => v.rule === 'cue-not-actionable') &&
        officialLint.ok === true,
      JSON.stringify({ vague, officialLint }),
    )

    // 7. search <= 2000 bytes and pointers <= 85% of search
    const officialPointers = buildRuleBlock('pointers')
    const sBytes = Buffer.byteLength(officialSearch, 'utf-8')
    const pBytes = Buffer.byteLength(officialPointers, 'utf-8')
    check(
      '7. search <= 2000 bytes and pointers >= 15% shorter than search',
      sBytes <= 2000 && pBytes <= sBytes * 0.85,
      `${pBytes} vs ${sBytes}`,
    )

    console.log(failures === 0 ? '\nALL RECALL SCOPE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
