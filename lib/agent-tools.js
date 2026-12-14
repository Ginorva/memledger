// dsh-memledger — agent tools registration layer.
//
// Registers the ledger tools the model can call. The shape follows dsh-unlag's
// working registration (ctx.tools.register(spec, label) inside ctx.effect, with
// a JSON-schema `parameters` and an `output.schema` plus `execute`), not a guess
// of my own.
//
// The point of these tools is iteration quality, not reporting: `ledger_check`
// answers "has this been done already, and has an earlier fix been reverted?"
// *before* the change, which is the only moment the answer is still cheap.
//
// Safety rules that are deliberate:
//
//  * Nothing here ever overwrites an existing ledger. `ledger_bootstrap`
//    refuses unless `force: true`, because scaffolding is destructive and a
//    real ledger with dozens of decisions is not a tool call's to discard.
//  * Creation requires an explicit `root`. Guessing a workspace before writing
//    files is how you write into the wrong repository.

import { initConfig, messageOf } from './scoring.js'
import { readRoot, readEntries } from './workspace-resolver.js'
import { statsRegistry } from './stats.js'
import { assertToolDefinition } from './tool-contract.js'
import { toLosslessJson } from './json-util.js'
import { buildGuidance, supportsHostGuidance } from './guidance.js'
import { createSuiteTool } from './suite-tool.js'
import { mapTool } from './tools/map.js'
import { checkTool } from './tools/check.js'
import { searchTool } from './tools/search.js'
import { addTool } from './tools/add.js'
import { requirementTool } from './tools/requirement.js'
import { verifyTool } from './tools/verify.js'
import { bootstrapTool } from './tools/bootstrap.js'
import { citeTool } from './tools/cite.js'

const PENDING = ['未做', '搁置', '待验证', '已回退', '已废弃', '进行中']

export const READONLY_TOOLS = new Set([
  'ledger_map',
  'ledger_check',
  'ledger_search',
  'ledger_verify',
  'ledger_cite',
])

export const CORE_TOOLS = new Set([
  'ledger_map',
  'ledger_check',
  'ledger_search',
  'ledger_add',
])

export const TOOL_MODES = ['full', 'core', 'readonly']

/**
 * Build MemLedger tool specs without requiring Cordis `ctx` (usable by DSH,
 * standalone MCP server, and CLI).
 */
export function buildToolSpecs(options = {}) {
  const ctx = options.ctx ?? null
  if (options.config) {
    initConfig({ config: options.config })
  } else if (ctx) {
    initConfig(ctx)
  }

  const allSpecs = [
    mapTool(),
    checkTool(),
    searchTool(),
    addTool(),
    requirementTool(),
    verifyTool(),
    createSuiteTool({ readRoot, readEntries }),
    bootstrapTool(ctx),
  ]
  if (options.includeCite === true || (Array.isArray(options.includeTools) && options.includeTools.includes('ledger_cite'))) {
    allSpecs.push(citeTool())
  }

  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'full'
  const include = Array.isArray(options.includeTools) && options.includeTools.length > 0
    ? new Set(options.includeTools)
    : null
  const exclude = Array.isArray(options.excludeTools) && options.excludeTools.length > 0
    ? new Set(options.excludeTools)
    : null

  return allSpecs.filter((spec) => {
    if (include) return include.has(spec.name)
    if (mode === 'core' && !CORE_TOOLS.has(spec.name)) return false
    if (mode === 'readonly' && !READONLY_TOOLS.has(spec.name)) return false
    if (exclude && exclude.has(spec.name)) return false
    return true
  })
}

/* ------------------------------------------------------------ register -- */

const rawOutputBySanitized = new WeakMap()

export function wrapLosslessSpec(spec) {
  if (!spec || typeof spec !== 'object' || typeof spec.execute !== 'function') return spec
  const origRender = spec.output?.render
  return {
    ...spec,
    output: spec.output
      ? {
          ...spec.output,
          render: typeof origRender === 'function'
            ? (args, value) => origRender(args, rawOutputBySanitized.get(value) ?? value)
            : origRender,
        }
      : spec.output,
    async execute(args, exec) {
      const pairing = {
        model: exec?.model || exec?.agent?.model || '',
        variant: exec?.ruleVariant || '',
      }
      const raw = await spec.execute(args, exec)
      try {
        const r = typeof raw?.root === 'string' && raw.root ? raw.root : (exec?.workspaceRoot || '')
        const st = statsRegistry.get(r)
        st.recordToolTurn(spec.name, raw?.ok !== false, pairing)
        if (raw?.ok === false && (raw?.verdict === 'line-number-banned' || raw?.refused === true)) {
          st.recordInterfaceMismatch(spec.name, raw?.verdict || 'refused', pairing)
        }
      } catch { /* best-effort */ }
      const meta = { sanitized: 0 }
      const safe = toLosslessJson(raw, meta)
      if (raw && typeof raw === 'object' && safe && typeof safe === 'object') {
        rawOutputBySanitized.set(safe, raw)
      }
      if (meta.sanitized > 0) {
        try {
          const r = typeof raw?.root === 'string' && raw.root ? raw.root : (exec?.workspaceRoot || '')
          statsRegistry.get(r).recordToolOutputSanitized(meta.sanitized)
        } catch { /* best-effort */ }
      }
      return safe
    },
  }
}

/**
 * Register the ledger tools, degrading gracefully.
 *
 * If this DSH build exposes no `tools` service, log cleanly and return
 * `{ ok: false, registered: 0, total: 0, failures }` instead of throwing into apply().
 */
export function registerAgentTools(ctx, log = () => {}) {
  // Apply user-tunable config from cordis.patch.yml (if available).
  // Missing or partial config gracefully falls back to DEFAULTS.
  initConfig(ctx)

  let tools
  try {
    tools = ctx.get('tools', false)
  } catch {
    tools = undefined
  }
  if (tools === undefined || tools === null || typeof tools.register !== 'function') {
    const reason = 'no tools service; ledger tools are unavailable in this build'
    log(reason)
    return { ok: false, registered: 0, total: 0, failures: [{ name: '*', reason }] }
  }
  if (typeof ctx.effect !== 'function') {
    const reason = 'no effect service; refusing to register tools that cannot be disposed'
    log(reason)
    return { ok: false, registered: 0, total: 0, failures: [{ name: '*', reason }] }
  }

  const specs = buildToolSpecs({ ctx, mode: 'full' })
  const useGuidance = supportsHostGuidance(ctx)
  const guidanceSpec = useGuidance ? buildGuidance() : null
  let registered = 0
  let schemaBytes = 0
  const failures = []
  for (const spec of specs) {
    schemaBytes += Buffer.byteLength(
      spec.name + JSON.stringify({ d: spec.description, p: spec.parameters }),
      'utf-8',
    )
    const contract = assertToolDefinition(spec)
    if (!contract.ok) {
      const reason = `contract invalid: ${contract.problems.join('; ')}`
      failures.push({ name: spec.name, reason })
      log(`could not register ${spec.name}: ${reason}`)
      continue
    }
    const withGuidance = guidanceSpec && READONLY_TOOLS.has(spec.name)
      ? { ...spec, guidance: guidanceSpec }
      : spec
    const wrapped = wrapLosslessSpec(withGuidance)
    try {
      ctx.effect(() => tools.register(wrapped, `memledger: ${spec.name}`), `memledger: ${spec.name}`)
      registered += 1
    } catch (cause) {
      const reason = messageOf(cause)
      failures.push({ name: spec.name, reason })
      log(`could not register ${spec.name}: ${reason}`)
    }
  }
  try {
    statsRegistry._default.recordToolSchemaBytes(schemaBytes)
  } catch { /* best-effort */ }
  return {
    ok: registered === specs.length && failures.length === 0,
    registered,
    total: specs.length,
    failures,
  }
}

export { PENDING }
