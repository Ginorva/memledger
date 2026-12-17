// Smoke test for Phase 1 zero-human MemLedger automation:
//   1. Machine-verified trust track via ledger_suite & runnable probes (plus TOCTOU tamper detection)
//   2. Hook post-success promotion (test-hook) & targeted edit contract guard
//   3. Zero-token deterministic self-healing patrol (hotspot antibody drafts + anchor-alias auto-rebind)
//   4. CLI `patrol` / `suite-run` and read-only `/api/memledger/patrol` route

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { handleHookPayload } from '../lib/hook-handler.js'
import { runCli } from '../lib/cli.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { readMachineVerified, readAnchorAliases, extractRunnableProbe } from '../lib/machine-verify.js'
import { loadSuite } from '../lib/suite.js'
import { canonicalEntryHash } from '../lib/approval.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-zero-human')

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

  write('package.json', JSON.stringify({ name: 'demo-app', version: '1.0.0' }, null, 2))
  write('src/calc.js', 'export function compute(x) { return x + 1 }\nexport function multiply(x, y) { return x * y }\n')
  write('src/uncovered.js', 'export function idle() { return 0 }\n')
  write('src/hotspot.js', 'export function fixBug() { return true }\n')
  write('src/renamed.js', 'export function newHandler() { return 42 }\n')
  write('test/calc.test.mjs', 'console.log("CALC_OK")\n')
  write('test/probe-fail.test.mjs', 'console.error("BOOM"); process.exit(1)\n')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  const routes = new Map()
  mod.apply({
    effect: (fn) => fn(),
    webServer: {
      register: (spec) => {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    },
    get: (name) => {
      if (name === 'tools') return { register: (spec) => { registered.set(spec.name, spec); return () => {} } }
      if (name === 'webServer') return { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path) } }
      return undefined
    },
    logger: () => ({ warn: () => {} }),
  })

  const addTool = registered.get('ledger_add')
  const checkTool = registered.get('ledger_check')
  const verifyTool = registered.get('ledger_verify')
  const suiteTool = registered.get('ledger_suite')

  // 1. Pending entry without verification fails evidenceGate (negative control)
  const e1 = await addTool.execute({
    root: LAB,
    title: '优化 compute 边界加法',
    type: '修复',
    status: '待验证',
    anchor: 'src/calc.js::compute',
    why: '避免负数输入溢出。',
    verify: 'node test/calc.test.mjs',
    keywords: ['compute', '溢出'],
  }, { agent: { id: 'agent-1' } })
  check('1a. pending entry lands', e1.ok === true, JSON.stringify(e1))

  const cBefore = await checkTool.execute({ root: LAB, paths: ['src/calc.js'] })
  check(
    '1b. unverified pending entry fails evidenceGate',
    cBefore.evidenceGate?.sufficient === false &&
      cBefore.verdicts[0]?.entries[0]?.approval === 'pending',
    JSON.stringify(cBefore),
  )

  // 2. Register & run suite covering src/calc.js -> auto machine-verified + promoted
  const sAdd = await suiteTool.execute({
    root: LAB,
    action: 'add',
    program: 'demo-app',
    title: 'compute 契约',
    covers: ['src/calc.js'],
    run: 'node test/calc.test.mjs',
    expect: { exit: 0, contains: ['CALC_OK'] },
  })
  check('2a. suite add succeeds', sAdd.ok === true, JSON.stringify(sAdd))

  const sRun = await suiteTool.execute({ root: LAB, action: 'run', program: 'demo-app' })
  const mvMap1 = readMachineVerified(LAB)
  check(
    '2b. suite run auto-verifies covered entry in sidecar',
    sRun.ok === true && sRun.passed === 1 && mvMap1.get(e1.entryId)?.verifiedBy === 'suite' && mvMap1.get(e1.entryId)?.promotedStatus === '已落地',
    JSON.stringify({ sRun, mv: mvMap1.get(e1.entryId) }),
  )

  const cAfter = await checkTool.execute({ root: LAB, paths: ['src/calc.js'] })
  const item1 = cAfter.verdicts[0]?.entries[0]
  check(
    '2c. check treats machine-verified entry as sufficient + promoted 已落地 + E3',
    cAfter.evidenceGate?.sufficient === true &&
      item1?.approval === 'machine-verified' &&
      item1?.verifiedBy === 'suite' &&
      item1?.status === '已落地' &&
      item1?.evidenceGrade === 'E3',
    JSON.stringify({ gate: cAfter.evidenceGate, item1 }),
  )

  const replayOk = await verifyTool.execute({ root: LAB, action: 'replay' })
  check('2d. sidecar verification keeps chain replay 100% intact', replayOk.ok === true, JSON.stringify(replayOk))

  // 3. Subsequent add on already-passing suite auto-verifies immediately
  const eAuto = await addTool.execute({
    root: LAB,
    title: '二次确认 multiply 契约保护',
    type: '决策',
    status: '已落地',
    anchor: 'src/calc.js::multiply',
    why: '已有绿色契约覆盖。',
    verify: 'node test/calc.test.mjs',
    keywords: ['契约', 'multiply'],
  }, { agent: { id: 'agent-1' } })
  check('3. add on green suite auto-verifies immediately', eAuto.ok === true && eAuto.machineVerified === true && eAuto.verifiedBy === 'suite', JSON.stringify(eAuto))

  // 4. TOCTOU tamper detection breaks machine-verified hash
  const ledgerPath = join(LAB, 'docs', '变更台账.md')
  const origLedger = readFileSync(ledgerPath, 'utf-8')
  writeFileSync(ledgerPath, origLedger.replaceAll('避免负数输入溢出。', '被暗改后的虚假理由。'), 'utf-8')
  const cTampered = await checkTool.execute({ root: LAB, paths: ['src/calc.js'] })
  const tamperedItem = cTampered.verdicts[0]?.entries?.find((x) => x.id === e1.entryId)
  check(
    '4. tampering machine-verified entry breaks hash (stale)',
    tamperedItem?.approval === 'stale' && cTampered.evidenceGate?.sufficient === false,
    JSON.stringify({ tamperedItem, gate: cTampered.evidenceGate }),
  )
  // Restore clean ledger for remaining checks
  writeFileSync(ledgerPath, origLedger, 'utf-8')

  // 5. Runnable probe verification (`ledger_verify action=probe`)
  const eProbePass = await addTool.execute({
    root: LAB,
    title: '可运行探针待验证条目',
    type: '修复',
    status: '待验证',
    anchor: 'src/uncovered.js::idle',
    why: '通过可重跑探针自动验签。',
    verify: 'node test/calc.test.mjs  # 注释不影响执行',
    keywords: ['探针', 'idle'],
  }, { agent: { id: 'agent-2' } })
  const eProbeFail = await addTool.execute({
    root: LAB,
    title: '失败探针条目（阴性对照）',
    type: '修复',
    status: '待验证',
    anchor: 'src/uncovered.js::idle',
    why: '验证失败探针不会误放行。',
    force: true,
    verify: 'node test/probe-fail.test.mjs',
    keywords: ['失败探针', 'idle'],
  }, { agent: { id: 'agent-2' } })
  const probeRes = await verifyTool.execute({ root: LAB, action: 'probe' })
  const mvMap2 = readMachineVerified(LAB)
  check(
    '5. action=probe passes valid probe and rejects failing probe',
    probeRes.ok === false &&
      mvMap2.get(eProbePass.entryId)?.verifiedBy === 'probe' &&
      !mvMap2.has(eProbeFail.entryId),
    JSON.stringify({ probeRes, passRec: mvMap2.get(eProbePass.entryId), failRec: mvMap2.get(eProbeFail.entryId) }),
  )

  // 6. Hook post-success promotion & targeted edit contract guard
  const eHook = await addTool.execute({
    root: LAB,
    title: 'Hook 成功后自动推进状态',
    type: '修复',
    status: '待验证',
    anchor: 'src/uncovered.js::idle',
    why: 'Bash 成功执行测试命令后自动验签。',
    force: true,
    verify: 'node test/calc.test.mjs',
    keywords: ['hook', 'auto-promote'],
  }, { agent: { id: 'agent-3' } })
  const cachePath = join(LAB, 'hook-cache.json')
  const hSuccess = handleHookPayload({
    session_id: 'sh-1',
    cwd: LAB,
    tool_name: 'Bash',
    tool_input: { command: 'node test/calc.test.mjs' },
    tool_response: { exitCode: 0, stdout: 'CALC_OK' },
  }, { root: LAB, cachePath, flush: false })
  const mvMap3 = readMachineVerified(LAB)
  check(
    '6a. hook promotes matching entry on exitCode=0 while keeping pushed=false',
    hSuccess.pushed === false &&
      hSuccess.reason === 'not-failed' &&
      mvMap3.get(eHook.entryId)?.verifiedBy === 'test-hook' &&
      mvMap3.get(eHook.entryId)?.promotedStatus === '已落地',
    JSON.stringify({ hSuccess, mv: mvMap3.get(eHook.entryId) }),
  )

  const hEditHit = handleHookPayload({
    session_id: 'sh-1',
    cwd: LAB,
    tool_name: 'Edit',
    tool_input: { file_path: 'src/calc.js' },
    tool_response: { ok: true },
  }, { root: LAB, cachePath, flush: false })
  const hEditDedup = handleHookPayload({
    session_id: 'sh-1',
    cwd: LAB,
    tool_name: 'Edit',
    tool_input: { file_path: 'src/calc.js' },
    tool_response: { ok: true },
  }, { root: LAB, cachePath, flush: false })
  const hEditUncovered = handleHookPayload({
    session_id: 'sh-1',
    cwd: LAB,
    tool_name: 'Edit',
    tool_input: { file_path: 'src/uncovered.js' },
    tool_response: { ok: true },
  }, { root: LAB, cachePath, flush: false })
  check(
    '6b. hook emits targeted contract guard on covered edit & deduplicates & skips uncovered',
    hEditHit.pushed === true &&
      hEditHit.reason === 'contract-guard' &&
      hEditHit.output?.hookSpecificOutput?.additionalContext?.includes('C-001') &&
      hEditDedup.pushed === false &&
      hEditUncovered.pushed === false,
    JSON.stringify({ hEditHit, hEditDedup, hEditUncovered }),
  )

  // 7. Zero-token patrol: hotspot antibody drafts + renamed anchor alias auto-rebind
  await addTool.execute({
    root: LAB,
    title: '热点修复第一轮',
    type: '修复',
    status: '已落地',
    anchor: 'src/hotspot.js::fixBug',
    why: '第一次修热点。',
    verify: 'node test/calc.test.mjs',
    signals: ['ERR_HOTSPOT'],
    keywords: ['热点', 'fixBug'],
  })
  await addTool.execute({
    root: LAB,
    title: '热点修复第二轮',
    type: '修复',
    status: '已落地',
    anchor: 'src/hotspot.js::fixBug',
    why: '第二次修热点。',
    force: true,
    verify: 'node test/calc.test.mjs',
    signals: ['ERR_HOTSPOT'],
    keywords: ['热点', 'fixBug'],
  })
  await addTool.execute({
    root: LAB,
    title: '符号已重命名的条目',
    type: '修复',
    status: '已落地',
    anchor: 'src/renamed.js::oldHandler',
    why: '测试重构符号自动重绑。',
    verify: 'node test/calc.test.mjs',
    keywords: ['重命名', 'oldHandler'],
  })

  // Point oldHandler -> newHandler via close edit-distance/prefix? Note oldHandler vs newHandler edit distance > 2;
  // let's also add an AST-nearest rename candidate (`newHandlerV1` vs `newHandler`) so nearestSymbol matches!
  await addTool.execute({
    root: LAB,
    title: '近似符号重命名条目',
    type: '修复',
    status: '已落地',
    anchor: 'src/renamed.js::newHandlerOld',
    why: '测试 AST 近似符号自动重绑。',
    verify: 'node test/calc.test.mjs',
    keywords: ['近似符号', 'newHandler'],
  })

  const patrolDry = await verifyTool.execute({ root: LAB, action: 'patrol' })
  check(
    '7a. patrol dry scan detects hotspot draft & alias candidate without mutating suite',
    patrolDry.ok === true &&
      (patrolDry.patrolSummary?.antibodyDraftsCount ?? 0) >= 1 &&
      (patrolDry.patrolSummary?.anchorAliasCandidatesCount ?? 0) >= 1 &&
      readAnchorAliases(LAB).size === 0,
    JSON.stringify(patrolDry.patrolSummary),
  )

  let patrolOut = ''
  const patrolCode = await runCli(
    ['patrol', '--apply', '--root', LAB, '--json'],
    { stdout: (s) => { patrolOut += s }, stderr: () => {} },
  )
  const patrolParsed = JSON.parse(patrolOut)
  const suiteAfterPatrol = loadSuite(LAB, 'demo-app')
  const aliasesAfter = readAnchorAliases(LAB)
  check(
    '7b. CLI patrol --apply adds antibody case & writes anchor alias',
    patrolCode === 0 &&
      patrolParsed.summary?.appliedDraftsCount >= 1 &&
      patrolParsed.summary?.appliedAliasesCount >= 1 &&
      suiteAfterPatrol.cases.some((c) => c.covers.includes('src/hotspot.js::fixBug') && c.expect?.notContains?.includes('ERR_HOTSPOT')) &&
      aliasesAfter.get('src/renamed.js::newHandlerOld')?.to === 'src/renamed.js::newHandler',
    JSON.stringify({ patrolParsed: patrolParsed.summary, cases: suiteAfterPatrol.cases, aliases: [...aliasesAfter.entries()] }),
  )

  const checkRebound = await checkTool.execute({ root: LAB, paths: ['src/renamed.js'] })
  const reboundItem = checkRebound.verdicts[0]?.entries?.find((x) => x.anchor === 'src/renamed.js::newHandlerOld')
  check(
    '7c. ledger_check resolves aliased anchor as alive with reboundTo',
    reboundItem?.anchorFreshness === 'alive' && reboundItem?.reboundTo === 'src/renamed.js::newHandler',
    JSON.stringify(reboundItem),
  )

  // Verify ledger_verify replay STILL passes after patrol --apply (main ledger untouched!)
  const replayAfterPatrol = await verifyTool.execute({ root: LAB, action: 'replay' })
  check('7d. chain replay stays valid after patrol --apply', replayAfterPatrol.ok === true, JSON.stringify(replayAfterPatrol))

  // 8. CLI suite-run & /api/memledger/patrol route
  let suiteRunOut = ''
  const suiteRunCode = await runCli(
    ['suite-run', '--paths', 'src/calc.js', '--root', LAB, '--json'],
    { stdout: (s) => { suiteRunOut += s }, stderr: () => {} },
  )
  const suiteRunParsed = JSON.parse(suiteRunOut)
  check('8a. CLI suite-run executes covering suite cleanly', suiteRunCode === 0 && suiteRunParsed.ok === true && suiteRunParsed.passed === 1, JSON.stringify(suiteRunParsed))

  const patrolHandler = routes.get('/api/memledger/patrol')
  let routeStatus = 0
  let routeBody = ''
  await patrolHandler(
    { url: `/api/memledger/patrol?root=${encodeURIComponent(LAB)}` },
    {
      writeHead(code) { routeStatus = code },
      end(body) { routeBody = body },
    },
  )
  const routeJson = JSON.parse(routeBody)
  check(
    '8b. GET /api/memledger/patrol returns patrol report & sidecar counts',
    routeStatus === 200 &&
      routeJson.ok === true &&
      routeJson.machineVerifiedCount >= 1 &&
      routeJson.anchorAliasCount >= 1 &&
      Boolean(routeJson.report?.generatedAt),
    JSON.stringify({ routeStatus, routeJson }),
  )

  // Verify canonicalEntryHash invariant holds on all entries in primary ledger
  const mgr = new LedgerManager(LAB)
  const allPrimary = mgr.readPrimaryEntries()
  check('9. all primary entries produce valid deterministic hashes', allPrimary.length >= 6 && allPrimary.every((e) => /^[0-9a-f]{64}$/.test(canonicalEntryHash(e))))
  check(
    '10. extractRunnableProbe rejects CJK prose mentioning binary name',
    extractRunnableProbe({ verify: '本地 node 验证导出与注册完好' }) === '' &&
      extractRunnableProbe({ verify: 'node test/calc.test.mjs # 正常注释' }) === 'node test/calc.test.mjs',
  )

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL ZERO-HUMAN AUTOMATION CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
