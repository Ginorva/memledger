// Smoke test for DSH 0.3.0 tool contract self-check & partial registration visibility (12-13 #1).

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertToolDefinition, assertToolDefinitions } from '../lib/tool-contract.js'
import { buildToolSpecs, registerAgentTools } from '../lib/agent-tools.js'
import { canonicalEntryHash } from '../lib/approval.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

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
  const specs = buildToolSpecs({ mode: 'full' })

  // 1. All 8 tools pass assertToolDefinition
  const batch = assertToolDefinitions(specs)
  check('1. all 8 tools pass assertToolDefinition', batch.ok && specs.length === 8, JSON.stringify(batch))

  // 2. Missing output.render fails and names the offending tool
  const addSpec = specs.find((s) => s.name === 'ledger_add')
  const noRender = { ...addSpec, output: { schema: addSpec.output.schema } }
  const noRenderRes = assertToolDefinition(noRender)
  check(
    '2. missing output.render fails and names the tool',
    !noRenderRes.ok && noRenderRes.problems.some((p) => p.includes('ledger_add') && p.includes('render')),
    JSON.stringify(noRenderRes),
  )

  // 3. output.schema.required referencing missing property fails
  const badReq = {
    ...addSpec,
    output: {
      ...addSpec.output,
      schema: {
        ...addSpec.output.schema,
        required: ['ok', 'message', 'nonexistentField'],
      },
    },
  }
  const badReqRes = assertToolDefinition(badReq)
  check(
    '3. output.schema.required missing from properties fails',
    !badReqRes.ok && badReqRes.problems.some((p) => p.includes('nonexistentField')),
    JSON.stringify(badReqRes),
  )

  // 4. parameters.additionalProperties !== false fails
  const badParams = {
    ...addSpec,
    parameters: { ...addSpec.parameters, additionalProperties: true },
  }
  const badParamsRes = assertToolDefinition(badParams)
  check(
    '4. parameters.additionalProperties !== false fails',
    !badParamsRes.ok && badParamsRes.problems.some((p) => p.includes('additionalProperties')),
    JSON.stringify(badParamsRes),
  )

  // 5. Partial registration failure is visible via log + statsRegistry
  const logs = []
  statsRegistry._default.toolRegistrationFailures = []
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => {
      if (name === 'tools') {
        return {
          register: (spec) => {
            if (spec.name === 'ledger_bootstrap') throw new Error('simulated host reject')
            return () => {}
          },
        }
      }
      return undefined
    },
    logger: () => ({ warn: (m) => logs.push(m) }),
  })
  check(
    '5. partial registration failure logs structured list and records stats',
    logs.some((l) => l.includes('partial tool registration') && l.includes('ledger_bootstrap')) &&
      statsRegistry._default.toolRegistrationFailures.some((f) => f.name === 'ledger_bootstrap'),
    JSON.stringify({ logs, recorded: statsRegistry._default.toolRegistrationFailures }),
  )

  // 6. Per-tool try/catch keeps remaining 7 tools registered when 1 fails
  const registered = new Map()
  const partialRes = registerAgentTools(
    {
      effect: (fn) => fn(),
      get: (name) => (name === 'tools'
        ? {
            register: (spec) => {
              if (spec.name === 'ledger_suite') throw new Error('boom')
              registered.set(spec.name, spec)
              return () => {}
            },
          }
        : undefined),
    },
    () => {},
  )
  check(
    '6. per-tool try/catch leaves 7 other tools registered on single failure',
    partialRes.registered === 7 && partialRes.total === 8 && registered.size === 7 && partialRes.failures.length === 1,
    JSON.stringify(partialRes),
  )

  // 7. engines.dsh carries 0.3.0 preview branch and closes <0.4.0-0
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
  check(
    '7. engines.dsh accepts 0.3.0-rc.1 line and caps <0.4.0-0',
    typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.3.0-alpha.1') && pkg.engines.dsh.includes('<0.4.0-0'),
    pkg.engines?.dsh,
  )

  // 8. All 8 tool names and required parameter shapes remain intact
  const expectedNames = ['ledger_map', 'ledger_check', 'ledger_search', 'ledger_add', 'ledger_requirement', 'ledger_verify', 'ledger_suite', 'ledger_bootstrap']
  check(
    '8. all 8 expected tool names intact with non-empty descriptions',
    expectedNames.every((n) => specs.some((s) => s.name === n && s.description.length > 0)),
  )

  // 9. canonicalEntryHash stability check
  const sampleEntry = {
    id: 'CL-20261213-01',
    title: '契约自检稳定',
    date: '2026-12-13',
    type: '决策',
    status: '已落地',
    repo: '本仓',
    why: '不改既有条目哈希',
    anchor: 'lib/tool-contract.js::assertToolDefinition',
    keywords: ['契约', '自检'],
  }
  check(
    '9. canonicalEntryHash remains deterministic',
    canonicalEntryHash(sampleEntry) === canonicalEntryHash({ ...sampleEntry }),
  )

  // 10. Nested type array (e.g. ['string', 'null']) in output.schema is rejected (DSH 0.3.0-rc.3)
  const mapSpec = specs.find((s) => s.name === 'ledger_map')
  const badArrayType = {
    ...mapSpec,
    output: {
      ...mapSpec.output,
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nested: { type: 'object', properties: { nullable: { type: ['string', 'null'] } }, additionalProperties: false },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
    },
  }
  const badArrayRes = assertToolDefinition(badArrayType)
  check(
    '10. nested type array in output.schema is rejected',
    !badArrayRes.ok && badArrayRes.problems.some((p) => p.includes('type arrays are not supported')),
    JSON.stringify(badArrayRes),
  )

  // 11. ledger_cite also passes assertToolDefinition
  const citeSpecs = buildToolSpecs({ mode: 'full', includeCite: true })
  check(
    '11. includeCite=true passes assertToolDefinitions (all 9 tools)',
    assertToolDefinitions(citeSpecs).ok && citeSpecs.length === 9,
  )

  console.log(failures === 0 ? '\nALL TOOL CONTRACT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
