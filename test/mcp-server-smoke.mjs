// End-to-end smoke test for MemLedger MCP stdio Server & portable `.memledger.json`.

import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildToolSpecs } from '../lib/agent-tools.js'
import { createMcpServer, parseMcpArgs } from '../lib/mcp-server.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-mcp-smoke')
const REPO = join(LAB, 'repo')
const EXTRA_REPO = join(LAB, 'extra-repo')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function runSubprocessMcp(args, requests) {
  const binPath = join(ROOT, 'bin', 'memledger-mcp.js')
  return await new Promise((resolveProc, rejectProc) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString('utf-8') })
    child.stderr.on('data', (d) => { err += d.toString('utf-8') })
    child.on('error', rejectProc)
    child.on('close', (code) => {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      const messages = lines.map((l) => JSON.parse(l))
      resolveProc({ code, messages, stderr: err })
    })
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n')
    }
    child.stdin.end()
  })
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(REPO, 'src'), { recursive: true })
  mkdirSync(join(EXTRA_REPO, 'docs'), { recursive: true })
  writeFileSync(join(REPO, 'src', 'app.js'), 'export function main() {\n  return 42\n}\n', 'utf-8')
  writeFileSync(join(EXTRA_REPO, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261201-01 · 跨仓缓存穿透保护

- **日期**：2026-12-01
- **类型**：修复
- **状态**：已落地
- **仓**：引擎仓
- **背景**：并发下未命中缓存击穿数据库
- **改动**：增加单飞锁
- **为什么**：便携 .memledger.json 多仓检索验证
- **取舍**：无
- **锚点**：engine/cache.js::fetchWithLock
- **commit**：def456
- **验收**：echo ok
- **关键词**：缓存穿透, 单飞锁

<!-- 条目:END -->
`, 'utf-8')
  writeFileSync(join(REPO, '.memledger.json'), JSON.stringify({
    ledgers: [{ path: '../extra-repo/docs/变更台账.md', label: '引擎仓' }],
  }), 'utf-8')

  try {
    console.log('tool modes & arg parsing:')
    const coreSpecs = buildToolSpecs({ mode: 'core' })
    const readonlySpecs = buildToolSpecs({ mode: 'readonly' })
    const fullSpecs = buildToolSpecs({ mode: 'full' })
    check('core mode exposes 4 tools', coreSpecs.length === 4, String(coreSpecs.length))
    check('readonly mode exposes 4 read-only tools', readonlySpecs.length === 4 && !readonlySpecs.some((s) => s.name === 'ledger_add'))
    check('full mode exposes 8 tools', fullSpecs.length === 8)
    const parsed = parseMcpArgs(['--root', REPO, '--mode=readonly', '--platform=codex'])
    check('parseMcpArgs parses flags', parsed.root === REPO && parsed.mode === 'readonly' && parsed.platform === 'codex')

    console.log('MCP JSON-RPC protocol & authority boundary:')
    const srv = createMcpServer({ root: REPO, mode: 'core', platform: 'claude' })
    const initRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code', version: '2.1.333' } },
    })
    check('initialize negotiates protocolVersion', initRes?.result?.protocolVersion === '2025-03-26')
    check('initialize exposes tools capability', Boolean(initRes?.result?.capabilities?.tools))

    const pingRes = await srv.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
    check('ping returns empty object', pingRes?.result && Object.keys(pingRes.result).length === 0)

    const listRes = await srv.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const listedTools = listRes?.result?.tools ?? []
    check('tools/list returns 4 core tools', listedTools.length === 4)
    const checkMeta = listedTools.find((t) => t.name === 'ledger_check')
    check('read-only tool carries readOnlyHint=true', checkMeta?.annotations?.readOnlyHint === true)
    const addMeta = listedTools.find((t) => t.name === 'ledger_add')
    check('write tool carries readOnlyHint=false', addMeta?.annotations?.readOnlyHint === false)

    const mapCall = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ledger_map', arguments: {} },
    })
    check('ledger_map succeeds via MCP', mapCall?.result?.isError === false && mapCall?.result?.structuredContent?.ok === true)

    // Negative control 1: MCP agent channel cannot forge authority='operator'
    const forgedOp = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'ledger_add',
        arguments: {
          title: 'MCP 越权尝试',
          type: '决策',
          status: '搁置',
          anchor: 'src/app.js::main',
          why: '测试 MCP 通道不允许写 operator 权限',
          authority: 'operator',
          keywords: ['越权测试', '权限边界'],
        },
      },
    })
    check('MCP refuses forged authority=operator', forgedOp?.result?.structuredContent?.verdict === 'authority-denied')

    // Valid MCP agent add
    const addCall = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'ledger_add',
        arguments: {
          title: 'MCP 正常决策入册',
          type: '新功能',
          status: '已落地',
          anchor: 'src/app.js::main',
          why: '验证跨平台 MCP 写入与 portable .memledger.json 共存',
          keywords: ['跨平台', 'mcp写入'],
        },
      },
    })
    check('MCP valid ledger_add succeeds', addCall?.result?.structuredContent?.ok === true, JSON.stringify(addCall))
    const ledgerText = readFileSync(join(REPO, 'docs', '变更台账.md'), 'utf-8')
    check('authoredBy records mcp(claude) provenance', ledgerText.includes('agent:mcp(claude)'))

    // Portable .memledger.json search
    const searchCall = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'ledger_search', arguments: { query: '缓存穿透' } },
    })
    check('portable .memledger.json extra ledger searchable via MCP', searchCall?.result?.structuredContent?.found === true)

    // Negative control 2: unknown/disabled tool returns JSON-RPC -32602
    const disabledCall = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'ledger_bootstrap', arguments: { root: REPO } },
    })
    check('disabled tool in core mode returns -32602', disabledCall?.error?.code === -32602)

    // Negative control 3: unknown method returns -32601
    const unknownMethod = await srv.handleMessage({ jsonrpc: '2.0', id: 9, method: 'resources/read' })
    check('unknown method returns -32601', unknownMethod?.error?.code === -32601)

    console.log('roots/list auto-discovery & Content-Length LSP framing:')
    const inStream = new PassThrough()
    const outStream = new PassThrough()
    const outChunks = []
    outStream.on('data', (c) => outChunks.push(c.toString('utf-8')))
    const rootSrv = createMcpServer({ mode: 'readonly', platform: 'codex' })
    rootSrv.attachStdio(inStream, outStream)
    const sendLsp = (obj) => {
      const s = JSON.stringify(obj)
      inStream.write(`Content-Length: ${Buffer.byteLength(s, 'utf-8')}\r\n\r\n${s}`)
    }
    sendLsp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: { roots: { listChanged: true } } },
    })
    sendLsp({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await new Promise((r) => setTimeout(r, 60))
    // Reply to server's roots/list request if emitted
    const joinedOut = outChunks.join('')
    const rootReqMatch = /"id":"(ml-srv-\d+)","method":"roots\/list"/.exec(joinedOut)
    check('server sent roots/list request on initialized', Boolean(rootReqMatch))
    if (rootReqMatch) {
      sendLsp({
        jsonrpc: '2.0',
        id: rootReqMatch[1],
        result: { roots: [{ uri: pathToFileURL(REPO).href, name: 'repo' }] },
      })
      await new Promise((r) => setTimeout(r, 40))
    }
    check('workspaceRoot updated via roots/list', rootSrv.getWorkspaceRoot() === REPO, rootSrv.getWorkspaceRoot())
    check('LSP framing preserved in output', joinedOut.includes('Content-Length:'))
    inStream.end()

    console.log('Real subprocess stdio MCP test (bin/memledger-mcp.js):')
    const procRes = await runSubprocessMcp(
      ['--root', REPO, '--mode=readonly', '--platform=codex'],
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ledger_check', arguments: { paths: ['src/app.js'] } } },
      ],
    )
    check('subprocess exited cleanly (code 0)', procRes.code === 0, procRes.stderr)
    check('subprocess returned 3 responses', procRes.messages.length === 3, String(procRes.messages.length))
    const checkMsg = procRes.messages.find((m) => m.id === 3)
    check('subprocess ledger_check found already-done entry', checkMsg?.result?.structuredContent?.verdicts?.[0]?.verdict === 'already-done')

    if (failures === 0) console.log('ALL MCP SERVER CHECKS PASSED')
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
}

await main()
if (failures > 0) process.exitCode = 1
