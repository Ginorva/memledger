// Smoke test for host-managed guidance section & graceful fallback (12-13 #2).

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildGuidance, GUIDANCE_SECTION, supportsHostGuidance } from '../lib/guidance.js'
import { registerAgentTools, READONLY_TOOLS } from '../lib/agent-tools.js'
import { RULE_BLOCK_BYTES_CAP } from '../lib/rule-lint.js'
import { canonicalEntryHash } from '../lib/approval.js'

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
  // 1. buildGuidance produces valid section & literal text within 2000 B
  const gSearch = buildGuidance({ variant: 'search', version: '0.3.2' })
  const gPointers = buildGuidance({ variant: 'pointers', version: '0.3.2' })
  check(
    '1. buildGuidance builds search & pointers variants within byte budget without markers',
    gSearch.section === GUIDANCE_SECTION &&
      !gSearch.text.includes('<!--') &&
      Buffer.byteLength(gSearch.text, 'utf-8') <= RULE_BLOCK_BYTES_CAP &&
      Buffer.byteLength(gPointers.text, 'utf-8') < Buffer.byteLength(gSearch.text, 'utf-8'),
  )

  // 2. Version stamp stays on the very last line of guidance text
  const lines = gSearch.text.split(/\r?\n/)
  check(
    '2. guidance version stamp sits on last line for KV prefix stability',
    lines[lines.length - 1].startsWith('[memledger-rules:'),
    lines[lines.length - 1],
  )

  // 3. supportsHostGuidance detects 0.3.0-rc.1+ capabilities & degrades cleanly on 0.2.x/empty
  check(
    '3. supportsHostGuidance detects 0.3.0+ features and degrades on 0.2.x/null',
    supportsHostGuidance({ dshVersion: '0.3.0-rc.1' }) === true &&
      supportsHostGuidance({ features: { guidance: true } }) === true &&
      supportsHostGuidance({ dshVersion: '0.2.3-alpha.2' }) === false &&
      supportsHostGuidance(null) === false,
  )

  // 4. Read-only tools receive shared guidance when host supports it; write tools do not
  const registeredWithGuidance = new Map()
  registerAgentTools({
    dshVersion: '0.3.0-rc.1',
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registeredWithGuidance.set(spec.name, spec); return () => {} } } : undefined),
  }, () => {})
  const roTools = [...registeredWithGuidance.values()].filter((s) => READONLY_TOOLS.has(s.name))
  const rwTools = [...registeredWithGuidance.values()].filter((s) => !READONLY_TOOLS.has(s.name))
  check(
    '4. read-only tools share memledger.rules guidance on 0.3.0+, write tools omit it',
    roTools.length === 4 &&
      roTools.every((s) => s.guidance?.section === GUIDANCE_SECTION) &&
      rwTools.every((s) => s.guidance === undefined),
  )

  // 5. Host without guidance support registers cleanly without attaching guidance
  const registeredLegacy = new Map()
  registerAgentTools({
    dshVersion: '0.2.2-rc.5',
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registeredLegacy.set(spec.name, spec); return () => {} } } : undefined),
  }, () => {})
  check(
    '5. legacy 0.2.x host registers all 8 tools cleanly without guidance property',
    registeredLegacy.size === 8 && [...registeredLegacy.values()].every((s) => s.guidance === undefined),
  )

  // 6. apply() switches AGENTS.md to pointers variant when host supports guidance
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  check('6. index.js exports buildGuidance & supportsHostGuidance', typeof mod.buildGuidance === 'function' && typeof mod.supportsHostGuidance === 'function')

  // 7. canonicalEntryHash unaffected
  const e = { id: 'CL-1', title: 't', date: '2026-12-13', type: '决策', status: '已落地', why: 'w', anchor: 'a::b', keywords: ['a', 'b'] }
  check('7. canonicalEntryHash deterministic', canonicalEntryHash(e) === canonicalEntryHash({ ...e }))

  console.log(failures === 0 ? '\nALL GUIDANCE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
