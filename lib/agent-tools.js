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
import { createSuiteTool } from './suite-tool.js'
import { mapTool } from './tools/map.js'
import { checkTool } from './tools/check.js'
import { searchTool } from './tools/search.js'
import { addTool } from './tools/add.js'
import { requirementTool } from './tools/requirement.js'
import { verifyTool } from './tools/verify.js'
import { bootstrapTool } from './tools/bootstrap.js'

const PENDING = ['未做', '搁置', '待验证', '已回退', '已废弃', '进行中']

export const READONLY_TOOLS = new Set([
  'ledger_map',
  'ledger_check',
  'ledger_search',
  'ledger_verify',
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

/**
 * Register the ledger tools, degrading gracefully.
 *
 * Tools are the whole product now — the dashboard half is gone. If this DSH
 * build exposes no `tools` service there is nothing useful left to do, so a
 * missing service logs and returns false instead of throwing into apply().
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
    log('no tools service; ledger tools are unavailable in this build')
    return false
  }
  if (typeof ctx.effect !== 'function') {
    log('no effect service; refusing to register tools that cannot be disposed')
    return false
  }

  const specs = buildToolSpecs({ ctx, mode: 'full' })
  let registered = 0
  let schemaBytes = 0
  for (const spec of specs) {
    schemaBytes += Buffer.byteLength(
      spec.name + JSON.stringify({ d: spec.description, p: spec.parameters }),
      'utf-8',
    )
    try {
      ctx.effect(() => tools.register(spec, `memledger: ${spec.name}`), `memledger: ${spec.name}`)
      registered += 1
    } catch (cause) {
      log(`could not register ${spec.name}: ${messageOf(cause)}`)
    }
  }
  try {
    statsRegistry._default.recordToolSchemaBytes(schemaBytes)
  } catch { /* best-effort */ }
  return registered === specs.length
}

export { PENDING }
