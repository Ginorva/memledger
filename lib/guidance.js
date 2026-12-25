// guidance.js — Host-managed guidance section builder & capability probe (12-13 #2).
//
// DSH >= 0.3.0-rc.1 renders tool `guidance: { section, text }` literally
// (immune to template interpolation), scopes it to visible tools, and shares
// the section across read-only tools registering the same `section` name.

import { buildRuleBlock, readRulePackageVersion } from './inject-rules.js'
import { BEGIN_MARKER, END_MARKER, RULE_BLOCK_BYTES_CAP } from './rule-lint.js'
import { readOptionalContextConfig, readOptionalContextProp } from './context-safe.js'

export const GUIDANCE_SECTION = 'memledger.rules'
export const DEFAULT_GUIDANCE_ORDER = 'TEAM_POLICY'

/**
 * Build `{ section: 'memledger.rules', order, text }` from the inner body of
 * `buildRuleBlock()`, stripping file-only BEGIN/END markers while keeping the
 * version stamp on the very last line for KV-prefix stability.
 */
export function buildGuidance(options = {}) {
  const variant = options?.variant === 'descriptive'
    ? 'descriptive'
    : (options?.variant === 'pointers' ? 'pointers' : 'search')
  const version = typeof options?.version === 'string' && options.version
    ? options.version
    : readRulePackageVersion()
  const order = typeof options?.order === 'string' && options.order
    ? options.order
    : DEFAULT_GUIDANCE_ORDER
  const block = buildRuleBlock(variant, { version })
  let inner = block
  if (inner.startsWith(BEGIN_MARKER)) inner = inner.slice(BEGIN_MARKER.length)
  if (inner.endsWith(END_MARKER)) inner = inner.slice(0, inner.length - END_MARKER.length)
  const text = inner.trim()
  if (Buffer.byteLength(text, 'utf-8') > RULE_BLOCK_BYTES_CAP) {
    throw new Error(`guidance text exceeds ${RULE_BLOCK_BYTES_CAP} bytes`)
  }
  return {
    section: GUIDANCE_SECTION,
    order,
    text,
  }
}

/**
 * Probe whether the running host context supports tool-level `guidance` (0.3.0-rc.1+).
 * Degrades silently to `false` on older hosts or mock contexts.
 */
export function supportsHostGuidance(ctx) {
  if (!ctx || typeof ctx !== 'object') return false
  try {
    const features = readOptionalContextProp(ctx, 'features', null)
    const config = readOptionalContextConfig(ctx)
    if (features?.guidance === true || config.supportsGuidance === true) return true
    const dshVersion = readOptionalContextProp(ctx, 'dshVersion', '')
    if (typeof dshVersion === 'string' && /^0\.[3-9]\./.test(dshVersion)) return true
    if (typeof ctx.get === 'function') {
      const dshTools = ctx.get('dsh-tools', false)
      if (dshTools && typeof dshTools.defineTool === 'function') return true
    }
  } catch {
    return false
  }
  return false
}
