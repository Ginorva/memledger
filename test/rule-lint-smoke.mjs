// Smoke test for rule shape lint, versioned rule blocks, and GET /api/memledger/rules-status.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildToolSpecs } from '../lib/agent-tools.js'
import {
  buildRuleBlock,
  ensureAgentsRulesInjected,
  inspectRulesStatus,
} from '../lib/inject-rules.js'
import { lintCoreToolSpecs, lintRuleBlock } from '../lib/rule-lint.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-rule-lint')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(LAB, { recursive: true })

  // 1. Official search & pointers blocks pass lint
  const searchBlock = buildRuleBlock('search')
  const pointersBlock = buildRuleBlock('pointers')
  const lintSearch = lintRuleBlock(searchBlock, { variant: 'search' })
  const lintPointers = lintRuleBlock(pointersBlock, { variant: 'pointers' })
  check('1a. official search block passes lint', lintSearch.ok === true, JSON.stringify(lintSearch))
  check('1b. official pointers block passes lint', lintPointers.ok === true, JSON.stringify(lintPointers))

  // 2. Negative examples caught by deterministic linter
  const badBroad = lintRuleBlock('2. **查重**：改代码前调 `ledger_check`。', { variant: 'search' })
  check('2a. catches broad-ask-first', !badBroad.ok && badBroad.violations.some((v) => v.rule === 'broad-ask-first'), JSON.stringify(badBroad))

  const badDelegate = lintRuleBlock('3. **入册**：每次改动后调 `ledger_add`。', { variant: 'search' })
  check('2b. catches always-delegate', !badDelegate.ok && badDelegate.violations.some((v) => v.rule === 'always-delegate'), JSON.stringify(badDelegate))

  const badEarlier = lintRuleBlock('2. **查重**：命中即用，不要重复排查。', { variant: 'search' })
  check('2c. catches treat-earlier-as-done', !badEarlier.ok && badEarlier.violations.some((v) => v.rule === 'treat-earlier-as-done'), JSON.stringify(badEarlier))

  const badBudget = lintRuleBlock('x'.repeat(2100), { variant: 'search' })
  check('2d. catches bytes-budget (> 2000 B)', !badBudget.ok && badBudget.violations.some((v) => v.rule === 'bytes-budget'), JSON.stringify(badBudget))

  // 3. Budget & variant ratio assertions
  check('3. search <= 2000 B', lintSearch.bytes <= 2000, String(lintSearch.bytes))
  check('4. pointers at least 15% shorter than search', lintPointers.bytes <= lintSearch.bytes * 0.85, `${lintPointers.bytes} vs ${lintSearch.bytes}`)

  // 5. Core tool surface cap (<= 2048 chars desc, <= 4000 B total)
  const coreLint = lintCoreToolSpecs(buildToolSpecs({ mode: 'core' }))
  check('5. core tool descriptions & schema within budget', coreLint.ok === true, JSON.stringify(coreLint))

  // 6. Failed lint refuses to overwrite existing file
  const agentsPath = join(LAB, 'AGENTS.md')
  const originalContent = '# Existing Rules\n\nKeep intact.\n'
  writeFileSync(agentsPath, originalContent, 'utf-8')
  const failedInject = ensureAgentsRulesInjected(agentsPath, {
    ruleBlock: '<!-- BEGIN DSH-MEMLEDGER-RULES -->\n改代码前调 ledger_check\n<!-- END DSH-MEMLEDGER-RULES -->',
  })
  check('6. lint failure leaves file untouched', !failedInject.ok && failedInject.updated === false && failedInject.reason === 'rule-lint-failed' && readFileSync(agentsPath, 'utf-8') === originalContent, JSON.stringify(failedInject))

  // 7. Outdated version stamp detected
  const oldBlock = searchBlock.replace(/\[memledger-rules:\s*v[^\]]+\]/, '[memledger-rules: v0.1.0 | variant=search]')
  writeFileSync(agentsPath, oldBlock + '\n', 'utf-8')
  const checkOnlyRes = ensureAgentsRulesInjected(agentsPath, { checkOnly: true })
  const statusRes = inspectRulesStatus(agentsPath)
  check('7a. outdated rule block flagged by checkOnly', checkOnlyRes.outdated === true && checkOnlyRes.reason === 'block-outdated', JSON.stringify(checkOnlyRes))
  check('7b. inspectRulesStatus reports installedVersion & outdated=true', statusRes.outdated === true && statusRes.installedVersion === '0.1.0', JSON.stringify(statusRes))

  // 8. Route GET /api/memledger/rules-status works
  const { registerRoutes } = await import(pathToFileURL(join(ROOT, 'lib', 'routes.js')).href)
  const handlers = new Map()
  registerRoutes({
    effect: (fn) => fn(),
    get: (name) => (name === 'webServer' ? { register: (spec) => { handlers.set(spec.path, spec.handler); return () => {} } } : undefined),
  })
  const rulesHandler = handlers.get('/api/memledger/rules-status')
  let routePayload = null
  if (rulesHandler) {
    let body = ''
    await rulesHandler(
      { url: `/api/memledger/rules-status?path=${encodeURIComponent(agentsPath)}` },
      { writeHead() {}, end(txt) { body = txt } },
    )
    routePayload = JSON.parse(body)
  }
  check('8. GET /api/memledger/rules-status returns status & coreToolsBudget', Boolean(routePayload) && routePayload.outdated === true && routePayload.coreToolsBudget?.ok === true, JSON.stringify(routePayload))

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL RULE LINT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
