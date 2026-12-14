// Smoke test for CoEvo-RSI TIMR diagnostics & Freehand descriptive rule variant (RQ-20261214-05).

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRuleBlock, ruleBlockPrefixOf } from '../lib/inject-rules.js'
import { lintRuleBlock, RULE_BLOCK_BYTES_CAP } from '../lib/rule-lint.js'
import { buildGuidance } from '../lib/guidance.js'
import { createMcpServer } from '../lib/mcp-server.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-coevo-freehand')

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
  mkdirSync(LAB, { recursive: true })

  try {
    // 1. Descriptive rule variant builds within budget and passes lint without workflow steps
    const descBlock = buildRuleBlock('descriptive', {
      version: '0.4.0',
      meter: 'meter: ledger=12 | unsettled=2 | timr=0%',
    })
    const descLint = lintRuleBlock(descBlock, { variant: 'descriptive' })
    check(
      '1. descriptive variant passes lint within budget and carries Meter & CLI coordinate',
      descLint.ok &&
        Buffer.byteLength(descBlock, 'utf-8') <= RULE_BLOCK_BYTES_CAP &&
        descBlock.includes('docs/变更台账.md') &&
        descBlock.includes('npx dsh-memledger') &&
        descBlock.includes('meter: ledger=12') &&
        !descBlock.includes('0. **建需求**'),
      JSON.stringify({ descLint, descBlock }),
    )

    // 2. no-prescriptive-workflow rejects workflow steps inside descriptive variant
    const pollutedDesc = '<!-- BEGIN DSH-MEMLEDGER-RULES -->\n0. **建需求**：必须先建。\n[memledger-rules: v0.4.0 | variant=descriptive]\n<!-- END DSH-MEMLEDGER-RULES -->'
    const pollutedLint = lintRuleBlock(pollutedDesc, { variant: 'descriptive' })
    check(
      '2. lint catches workflow creep inside descriptive variant',
      !pollutedLint.ok && pollutedLint.violations.some((v) => v.rule === 'no-prescriptive-workflow'),
      JSON.stringify(pollutedLint),
    )

    // 3. ruleBlockPrefixOf('descriptive') is byte-identical across versions & buildGuidance supports it
    const pA = ruleBlockPrefixOf('descriptive', { version: '0.4.0' }).join('\n')
    const pB = ruleBlockPrefixOf('descriptive', { version: '0.5.0' }).join('\n')
    const gDesc = buildGuidance({ variant: 'descriptive', version: '0.4.0' })
    check(
      '3. descriptive prefix is stable across versions & buildGuidance supports descriptive',
      pA === pB && gDesc.section === 'memledger.rules' && gDesc.text.includes('variant=descriptive'),
    )

    // 4. CoEvo-RSI TIMR & Model-Harness pairing tracks mismatches vs turns
    const st = statsRegistry.get(LAB)
    st.interfaceTurns = 0
    st.interfaceMismatches = 0
    st.mismatchByKind = {}
    st.pairingStats = {}
    for (let i = 0; i < 8; i += 1) {
      st.recordToolTurn('ledger_check', true, { model: 'qwen3.5-9b', variant: 'descriptive' })
    }
    const preReady = st.timrStats()
    st.recordToolTurn('ledger_add', false, { model: 'qwen3.5-9b', variant: 'descriptive' })
    st.recordInterfaceMismatch('ledger_add', 'input-required', { model: 'qwen3.5-9b', variant: 'descriptive' })
    st.recordToolTurn('ledger_search', true, { model: 'qwen3.5-9b', variant: 'descriptive' })
    const postReady = st.timrStats()
    check(
      '4. TIMR stays insufficient <10 turns and computes exact rate & pairing matrix >=10 turns',
      preReady.status === 'insufficient' &&
        postReady.status === 'ready' &&
        postReady.turns === 10 &&
        postReady.mismatches === 1 &&
        postReady.rate === 0.1 &&
        postReady.pairings['qwen3.5-9b|descriptive']?.timr === 0.1 &&
        st.toCompactSummary().includes('接口错配 10%'),
      JSON.stringify({ preReady, postReady, summary: st.toCompactSummary() }),
    )

    // 5. MCP server records TIMR mismatches on unknown-tool / invalid-args / input-required
    const mcpLab = join(LAB, 'mcp-timr')
    mkdirSync(mcpLab, { recursive: true })
    const srv = createMcpServer({ root: mcpLab, mode: 'core' })
    await srv.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', clientInfo: { name: 'test-model' } } })
    await srv.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } })
    await srv.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ledger_add', arguments: { title: 'missing' } } })
    const mcpSt = statsRegistry.get(mcpLab).timrStats()
    check(
      '5. MCP server records unknown-tool & input-required mismatches automatically',
      mcpSt.turns === 2 &&
        mcpSt.mismatches === 2 &&
        mcpSt.byKind['unknown-tool'] === 1 &&
        mcpSt.byKind['input-required'] === 1,
      JSON.stringify(mcpSt),
    )

    console.log(failures === 0 ? '\nALL COEVO FREEHAND CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
