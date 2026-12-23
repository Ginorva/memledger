// module-graph-smoke.mjs — smoke tests for static dependency graph, focus pack,
// module health report, ledger_map view=focus/health, and CLI flags.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import {
  buildFocusPack,
  buildHealthReport,
  buildModuleGraph,
  checkFocusBoundary,
  clearFocusScope,
  extractStaticImports,
  findCycles,
  moduleOfPath,
  readFocusScope,
  renderFocusPackMarkdown,
  renderHealthReportMarkdown,
  writeFocusScope,
} from '../lib/module-graph.js'
import { handleHookPayload } from '../lib/hook-handler.js'
import { runCli } from '../lib/cli.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LAB = mkdtempSync(join(tmpdir(), 'memledger-modgraph-'))

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + String(detail).slice(0, 300)))
  }
}

function write(rel, content) {
  const abs = join(LAB, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf-8')
}

function fakeCtx() {
  const registered = new Map()
  return {
    registered,
    webServer: { register: () => () => {} },
    effect(fn) { return fn() },
    get(name, strict) {
      if (name === 'tools') return { register: (spec) => { registered.set(spec.name, spec); return () => registered.delete(spec.name) } }
      if (name === 'sessions' || name === 'sessionQuery') return undefined
      if (strict === false) return undefined
      throw new Error('missing service: ' + name)
    },
    logger: { info() {}, warn() {}, error() {} },
    config: {},
  }
}

try {
  // 1. Unit: static import extraction & comment stripping
  console.log('1. extractStaticImports:')
  const jsSpecs = extractStaticImports('src/a.js', [
    '// import { fake } from "./ghost.js"',
    '/* export * from "./block-ghost.js" */',
    'import { foo } from "./foo.js"',
    'import "node:fs"',
    'export { bar } from "../shared/bar.js"',
    'const baz = require("./baz")',
    'const url = "https://example.com//not-a-comment"',
    'import side from "./side.ts"',
  ].join('\n'))
  const jsList = jsSpecs.map((s) => s.spec)
  check('ignores line & block commented imports', !jsList.includes('./ghost.js') && !jsList.includes('./block-ghost.js'), jsList)
  check('captures import / export from / require', jsList.includes('./foo.js') && jsList.includes('../shared/bar.js') && jsList.includes('./baz') && jsList.includes('./side.ts'), jsList)
  check('captures external specifier without crashing on URL', jsList.includes('node:fs'), jsList)

  const pySpecs = extractStaticImports('pkg/a.py', [
    '# from .ghost import x',
    'from .utils import helper',
    'from ..core.base import Base',
    'import json, os as operating_system',
  ].join('\n'))
  const pyList = pySpecs.map((s) => s.spec)
  check('parses Python relative & absolute imports', pyList.includes('.utils') && pyList.includes('..core.base') && pyList.includes('json') && pyList.includes('os'), pyList)
  check('ignores commented Python import', !pyList.includes('.ghost'), pyList)

  // 2. Unit: Tarjan cycle detection
  console.log('2. findCycles:')
  const adj = new Map([
    ['a', ['b']],
    ['b', ['c']],
    ['c', ['a']],
    ['d', ['e']],
    ['e', []],
  ])
  const cycles = findCycles(adj)
  check('finds exact 3-node cycle and ignores DAG', cycles.length === 1 && cycles[0].join(',') === 'a,b,c', JSON.stringify(cycles))

  // 3. Fixture repo: multi-module JS/TS + Python + cycle + bare base + ledger + contract
  console.log('3. Fixture repo module graph:')
  write('package.json', JSON.stringify({ name: 'demo-app', version: '1.0.0' }, null, 2))
  // Base file imported by 3 production files -> fanIn = 3
  write('src/core/util.js', 'export function sharedHelper(x) { return x + 1 }\n')
  write('src/core/a.js', 'import { sharedHelper } from "./util.js"\nimport { bFn } from "../api/b.js"\nexport function aFn() { return sharedHelper(1) + bFn() }\n')
  write('src/api/b.js', 'import { sharedHelper } from "../core/util.js"\nimport { aFn } from "../core/a.js"\nexport function bFn() { return sharedHelper(2) }\nexport function callA() { return aFn() }\n')
  write('src/api/handler.ts', 'import { sharedHelper } from "../core/util.js"\nimport { pick } from "./helper.js"\nexport function handle() { return pick(sharedHelper(3)) }\n')
  // NodeNext `.js` -> `.ts` resolution
  write('src/api/helper.ts', 'export function pick(v) { return v }\n')
  // Test file should NOT inflate prod fanIn
  write('test/util.test.js', 'import { sharedHelper } from "../src/core/util.js"\nconsole.log(sharedHelper(1))\n')
  // Python module
  write('pymod/utils.py', 'def norm(s):\n    return s.strip()\n')
  write('pymod/main.py', 'from .utils import norm\ndef run(s):\n    return norm(s)\n')

  // Ledger with a rollback + repeated repairs on src/core/util.js
  write('docs/变更台账.md', [
    '# 变更台账',
    '',
    '<!-- 决策索引:BEGIN -->',
    '| ID | 日期 | 状态 | 标题 |',
    '|---|---|---|---|',
    '<!-- 决策索引:END -->',
    '',
    '<!-- 条目:BEGIN -->',
    '### CL-20261201-01 · 第一次修 util 越界',
    '- **类型**：修复',
    '- **状态**：已落地',
    '- **锚点**：`src/core/util.js::sharedHelper`',
    '- **为什么**：边界检查缺失',
    '- **关键词**：util, 越界',
    '',
    '### CL-20261202-01 · 第二次修 util 回归',
    '- **类型**：修复',
    '- **状态**：已回退',
    '- **锚点**：`src/core/util.js::sharedHelper`',
    '- **为什么**：改动触发上游回归，先回退',
    '- **关键词**：util, 回归',
    '<!-- 条目:END -->',
  ].join('\n'))

  // Contract covering src/api/b.js (downstream of util.js), NOT util.js directly
  write('docs/验收/demo-app.json', JSON.stringify({
    program: 'demo-app',
    cases: [
      {
        id: 'C-001',
        title: 'bFn contract',
        run: 'node -e "process.exit(0)"',
        expect: { exit: 0 },
        weight: 1,
        status: 'active',
        covers: ['src/api/b.js::bFn'],
      },
    ],
  }, null, 2))

  const graph = buildModuleGraph(LAB)
  const utilNode = graph.fileMap.get('src/core/util.js')
  const helperNode = graph.fileMap.get('src/api/helper.ts')
  const pyUtils = graph.fileMap.get('pymod/utils.py')

  check('computes prod fanIn=3 excluding test file', utilNode?.fanIn === 3 && utilNode?.testFanIn === 1, JSON.stringify({ fanIn: utilNode?.fanIn, testFanIn: utilNode?.testFanIn }))
  check('resolves TS NodeNext .js -> .ts import', helperNode?.fanIn === 1, String(helperNode?.fanIn))
  check('resolves Python relative import', pyUtils?.fanIn === 1, String(pyUtils?.fanIn))
  check('detects file-level cycle a.js <-> b.js', graph.fileCycles.some((c) => c.includes('src/core/a.js') && c.includes('src/api/b.js')), JSON.stringify(graph.fileCycles))
  check('detects module-level cycle src/core <-> src/api', graph.moduleCycles.some((c) => c.includes('src/core') && c.includes('src/api')), JSON.stringify(graph.moduleCycles))
  check('moduleOfPath groups src/core cleanly', moduleOfPath('src/core/util.js') === 'src/core')

  // 4. Focus pack on src/core/util.js
  console.log('4. buildFocusPack:')
  const pack = buildFocusPack(LAB, 'src/core/util.js', { graph })
  const packMd = renderFocusPackMarkdown(pack)
  check('focus pack matches target file', pack.matchedCount === 1)
  check('focus pack lists downstream prod & test', pack.downstream.some((d) => d.path === 'src/api/b.js') && pack.downstream.some((d) => d.path === 'test/util.test.js' && d.isTest))
  check('focus pack surfaces rollback ledger entry first', pack.ledger.entries[0]?.id === 'CL-20261202-01', JSON.stringify(pack.ledger.entries))
  check('focus pack distinguishes downstream contract', pack.contracts.direct.length === 0 && pack.contracts.downstream.some((c) => c.id === 'C-001'), JSON.stringify(pack.contracts))
  check('focus markdown stays compact and readable', packMd.includes('模块修复卡') && packMd.includes('CL-20261202-01') && packMd.includes('demo-app:C-001'), packMd)

  // 5. Health report
  console.log('5. buildHealthReport:')
  const health = buildHealthReport(LAB, { graph })
  const healthMd = renderHealthReportMarkdown(health)
  check('health report detects bare base util.js', health.bareBases.some((b) => b.path === 'src/core/util.js'), JSON.stringify(health.bareBases))
  check('health report surfaces repeated hotspot', health.repeatedHotspots.some((h) => h.path === 'src/core/util.js'), JSON.stringify(health.repeatedHotspots))
  check('health markdown includes cycle and bare base sections', healthMd.includes('模块健康体检') && healthMd.includes('src/core/a.js') && healthMd.includes('src/core/util.js'), healthMd)

  // 6. Truncation reporting
  console.log('6. truncation warning:')
  const truncatedGraph = buildModuleGraph(LAB, { maxFiles: 2 })
  check('marks truncated=true when maxFiles hit', truncatedGraph.truncated === true && truncatedGraph.truncatedReason === 'maxFiles', JSON.stringify({ truncated: truncatedGraph.truncated, reason: truncatedGraph.truncatedReason }))

  // 7. ledger_map tool end-to-end (focus / health / missing scope / skeleton compat)
  console.log('7. ledger_map tool integration:')
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const ctx = fakeCtx()
  mod.apply(ctx)
  const mapTool = ctx.registered.get('ledger_map')

  const noScope = await mapTool.execute({ root: LAB, view: 'focus' })
  check('view=focus without scope fails cleanly', noScope.ok === false && noScope.view === 'focus', JSON.stringify(noScope))

  const focusRes = await mapTool.execute({ root: LAB, view: 'focus', scope: 'src/core' })
  check('view=focus returns ok with graph metadata', focusRes.ok === true && focusRes.view === 'focus' && focusRes.cycleCount >= 1 && focusRes.edgeCount >= 1, JSON.stringify({ ok: focusRes.ok, cycleCount: focusRes.cycleCount, edgeCount: focusRes.edgeCount }))

  const healthRes = await mapTool.execute({ root: LAB, view: 'health' })
  check('view=health returns ok and bare base warning', healthRes.ok === true && healthRes.view === 'health' && healthRes.message.includes('src/core/util.js'), healthRes.message.slice(0, 200))

  const skelScoped = await mapTool.execute({ root: LAB, scope: 'src/core/util.js' })
  check('default skeleton scope stays structural and local', skelScoped.ok === true && skelScoped.view === 'skeleton' && skelScoped.message.includes('sharedHelper') && !skelScoped.message.includes('pymod/main.py'), skelScoped.message.slice(0, 200))

  // 8. CLI integration
  console.log('8. CLI integration:')
  let cliOut = ''
  const codeHealth = await runCli(['map', '--health', '--root', LAB], { stdout: (s) => { cliOut += s }, stderr: () => {} })
  check('CLI map --health exits 0 and renders report', codeHealth === 0 && cliOut.includes('模块健康体检'), cliOut.slice(0, 200))

  let cliFocus = ''
  const codeFocus = await runCli(['map', '--focus', '--scope', 'src/core/util.js', '--root', LAB, '--json'], { stdout: (s) => { cliFocus += s }, stderr: () => {} })
  const parsedFocus = JSON.parse(cliFocus || '{}')
  check('CLI map --focus --json exits 0 with view=focus', codeFocus === 0 && parsedFocus.ok === true && parsedFocus.view === 'focus', cliFocus.slice(0, 200))

  // 8b. Soft focus boundary fence (PostToolUse hook + TTL + --unfocus)
  console.log('8b. soft focus boundary guard:')
  const savedFocus = readFocusScope(LAB)
  check('view=focus persists active focus-scope.json', savedFocus !== null && savedFocus.scope === 'src/core/util.js', JSON.stringify(savedFocus))
  check('editing target file stays quiet', checkFocusBoundary(LAB, 'src/core/util.js').inScope === true)
  check('editing test file is not treated as drift', checkFocusBoundary(LAB, 'test/util.test.js').inScope === true)
  check('editing docs file is not treated as drift', checkFocusBoundary(LAB, 'docs/README.md').inScope === true)

  // Set focus on src/api/handler.ts (upstream: util.js, helper.ts)
  const handlerFocus = await mapTool.execute({ root: LAB, view: 'focus', scope: 'src/api/handler.ts' })
  check('focus switches cleanly to handler.ts', handlerFocus.ok === true && readFocusScope(LAB)?.scope === 'src/api/handler.ts')
  const upRes = checkFocusBoundary(LAB, join(LAB, 'src/core/util.js'))
  check('detects absolute-path edit on 1-hop upstream', upRes.active === true && upRes.inScope === false && upRes.relation === 'upstream', JSON.stringify(upRes))

  // Focus on src/core/util.js (downstream: src/api/b.js which has contract C-001)
  await mapTool.execute({ root: LAB, view: 'focus', scope: 'src/core/util.js' })
  const hookDown = handleHookPayload({
    tool_name: 'Edit',
    cwd: LAB,
    session_id: 'focus-test-1',
    tool_input: { file_path: 'src/api/b.js' },
    tool_response: { exitCode: 0 },
  }, { root: LAB, flush: false })
  check('hook merges contract-guard and downstream focus-fence', hookDown.pushed === true && hookDown.reason === 'contract-guard' && hookDown.note.includes('契约提醒') && hookDown.note.includes('1-hop 下游调用方'), JSON.stringify(hookDown))

  const hookOut = handleHookPayload({
    tool_name: 'Edit',
    cwd: LAB,
    session_id: 'focus-test-1',
    tool_input: { file_path: 'pymod/main.py' },
    tool_response: { exitCode: 0 },
  }, { root: LAB, flush: false })
  check('hook warns on unrelated out-of-scope edit', hookOut.pushed === true && hookOut.reason === 'focus-fence' && hookOut.note.includes('超出当前焦点'), JSON.stringify(hookOut))

  const hookOutDedup = handleHookPayload({
    tool_name: 'Edit',
    cwd: LAB,
    session_id: 'focus-test-1',
    tool_input: { file_path: 'pymod/main.py' },
    tool_response: { exitCode: 0 },
  }, { root: LAB, flush: false })
  check('hook deduplicates repeated out-of-scope edit notice', hookOutDedup.pushed === false, JSON.stringify(hookOutDedup))

  // TTL expiration
  writeFocusScope(LAB, pack, { ttlHours: 1, nowMs: Date.now() - 2 * 3600_000 })
  check('expired focus scope becomes inactive automatically', readFocusScope(LAB) === null && checkFocusBoundary(LAB, 'pymod/main.py').active === false)

  // Clear via CLI --unfocus
  await mapTool.execute({ root: LAB, view: 'focus', scope: 'src/core/util.js' })
  let cliUnfocus = ''
  const codeUnfocus = await runCli(['map', '--unfocus', '--root', LAB], { stdout: (s) => { cliUnfocus += s }, stderr: () => {} })
  check('CLI map --unfocus clears active focus scope', codeUnfocus === 0 && cliUnfocus.includes('已关闭') && readFocusScope(LAB) === null, cliUnfocus)
  clearFocusScope(LAB)

  // 9. Self-check on MemLedger repo itself (read-only)
  console.log('9. self-scan on MemLedger:')
  const selfGraph = buildModuleGraph(ROOT)
  const selfHealth = buildHealthReport(ROOT, { graph: selfGraph })
  check('self-scan parses modules and edges cleanly', selfHealth.summary.moduleCount >= 2 && selfHealth.summary.edgeCount >= 10, JSON.stringify(selfHealth.summary))
  check('ledger-manager imports validator.js directly', Boolean(selfGraph.fileMap.get('lib/ledger-manager.js')?.imports?.includes('lib/validator.js')))
  check('hook-handler + module-graph introduced no new file cycles', selfHealth.summary.fileCycleCount === 1, JSON.stringify(selfHealth.fileCycles))
  const selfMapFocus = buildFocusPack(ROOT, 'lib/tools/map.js', { graph: selfGraph })
  check('sub-package focus pack merges parent suite contract hits', selfMapFocus.contracts.direct.some((c) => c.id === 'C-035' || c.id === 'C-063'), JSON.stringify(selfMapFocus.contracts.direct))
  console.log('    self summary:', JSON.stringify(selfHealth.summary))
} finally {
  rmSync(LAB, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\nFAILED: ${failures}`)
  process.exitCode = 1
} else {
  console.log('\nALL MODULE-GRAPH SMOKE CHECKS PASSED')
}
