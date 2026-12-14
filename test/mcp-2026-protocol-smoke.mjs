// Smoke test for MCP 2026-07-28 protocol upgrade, input_required, _meta envelope check,
// and tools/list byte-budget trimming (12-08 #2).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMcpServer, parseMcpArgs, fileUriToPath } from '../lib/mcp-server.js'
import { buildToolSpecs, READONLY_TOOLS } from '../lib/agent-tools.js'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-mcp-2026')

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
  writeFileSync(join(LAB, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')

  try {
    // 1. Client requesting 2026-07-28 negotiates 2026-07-28 with resultType:'complete'
    const srv = createMcpServer({ root: LAB, mode: 'full', platform: 'claude' })
    const init2026 = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2026-07-28', clientInfo: { name: 'claude-code', version: '2.2.0' } },
    })
    check(
      '1. negotiates 2026-07-28 with resultType=complete and compatibility metadata',
      init2026?.result?.protocolVersion === '2026-07-28' &&
        init2026?.result?.resultType === 'complete' &&
        init2026?.result?.serverInfo?.compatibility?.roots === 'deprecated',
      JSON.stringify(init2026?.result),
    )

    // 2. Client requesting 2025-06-18 still negotiates 2025-06-18 (backward compatibility)
    const srvLegacy = createMcpServer({ root: LAB, mode: 'core' })
    const init2025 = await srvLegacy.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    })
    check(
      '2. backward compatible with 2025-06-18',
      init2025?.result?.protocolVersion === '2025-06-18' && init2025?.result?.resultType === 'complete',
    )

    // 3. Unknown protocol version falls back to 2026-07-28 and discloses negotiated version
    const srvFallback = createMcpServer({ root: LAB, mode: 'core' })
    const initUnknown = await srvFallback.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    })
    check(
      '3. unknown protocol version falls back to 2026-07-28',
      initUnknown?.result?.protocolVersion === '2026-07-28' &&
        Array.isArray(initUnknown?.result?.serverInfo?.compatibility?.protocolVersions),
    )

    // 4. tools/call result contains resultType:'complete'
    const mapRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'ledger_map',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
    })
    check(
      '4. tools/call returns resultType=complete when _meta protocolVersion matches',
      mapRes?.result?.resultType === 'complete' && mapRes?.result?.structuredContent?.ok === true,
      JSON.stringify(mapRes),
    )

    // 5. ledger_add missing required fields returns input_required without touching ledger on disk
    const mgr = new LedgerManager(LAB)
    const beforeCount = mgr.readPrimaryEntries().length
    const missingRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'ledger_add',
        arguments: { title: '半成品输入' },
      },
    })
    const afterCount = mgr.readPrimaryEntries().length
    check(
      '5. ledger_add missing required fields returns resultType=input_required without writing disk',
      missingRes?.result?.resultType === 'input_required' &&
        Array.isArray(missingRes?.result?.inputRequired?.missing) &&
        missingRes.result.inputRequired.missing.includes('why') &&
        missingRes.result.inputRequired.missing.includes('anchor') &&
        beforeCount === afterCount,
      JSON.stringify(missingRes?.result),
    )

    // 6. _meta protocolVersion mismatch returns UnsupportedProtocolVersionError
    const mismatchRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'ledger_map',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2024-11-05' },
      },
    })
    check(
      '6. _meta protocolVersion mismatch returns UnsupportedProtocolVersionError',
      mismatchRes?.error?.data?.name === 'UnsupportedProtocolVersionError' &&
        mismatchRes?.error?.message?.includes('UnsupportedProtocolVersionError'),
      JSON.stringify(mismatchRes),
    )

    // 7. tools/list exceeding mcpSchemaBytesCap trims to READONLY_TOOLS and states why
    const srvTrim = createMcpServer({
      root: LAB,
      mode: 'full',
      config: { mcpSchemaBytesCap: 500, mcpSchemaBytesWarn: 300 },
      log: () => {},
    })
    const listTrimmed = await srvTrim.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' })
    const trimmedNames = (listTrimmed?.result?.tools ?? []).map((t) => t.name)
    check(
      '7. tools/list over mcpSchemaBytesCap trims to READONLY_TOOLS with instructions',
      listTrimmed?.result?.budgetTrimmed === true &&
        trimmedNames.length >= 4 &&
        trimmedNames.every((n) => READONLY_TOOLS.has(n)) &&
        String(listTrimmed?.result?.instructions || '').includes('只读'),
      JSON.stringify({ trimmedNames, instructions: listTrimmed?.result?.instructions }),
    )

    // 8. Existing parseMcpArgs / fileUriToPath / buildToolSpecs remain unchanged
    const parsed = parseMcpArgs(['--root', LAB, '--read-only', '--platform=codex'])
    const specs = buildToolSpecs({ mode: 'full' })
    check(
      '8. parseMcpArgs, fileUriToPath, and buildToolSpecs preserve existing behavior',
      parsed.root === LAB &&
        parsed.mode === 'readonly' &&
        parsed.platform === 'codex' &&
        fileUriToPath(LAB) === LAB &&
        specs.length === 8,
    )

    console.log(failures === 0 ? '\nALL MCP 2026 PROTOCOL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
