// injection-snapshot.js — Point-by-point machine-readable contract snapshot
// of MemLedger's injected prompt surface (#9).
//
// Lets host upgrades be verified deterministically: if a version bump alters
// rule-block prefix bytes, moves the version stamp off the last line, introduces
// hidden characters, or blows core tool schema budgets, `diffInjectionSnapshots`
// pinpoints the exact drifted field.

import { createHash } from 'node:crypto'
import { buildRuleBlock, readRulePackageVersion, ruleBlockPrefixOf } from './inject-rules.js'
import { BEGIN_MARKER, END_MARKER, INVISIBLE_UNICODE_RE, lintCoreToolSpecs, lintRuleBlock } from './rule-lint.js'
import { buildToolSpecs } from './agent-tools.js'

const VARIANTS = ['search', 'pointers', 'descriptive']

function sha256Short(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf-8').digest('hex').slice(0, 16)
}

/**
 * Produce a deterministic snapshot of all injected rule-block variants and core tool specs.
 */
export function buildInjectionSnapshot(options = {}) {
  const version = typeof options?.version === 'string' && options.version
    ? options.version
    : readRulePackageVersion()

  const variants = {}
  for (const variant of VARIANTS) {
    const block = buildRuleBlock(variant, { version })
    const prefix = ruleBlockPrefixOf(variant, { version })
    const lint = lintRuleBlock(block, { variant })
    const lines = block.split('\n')
    const inner = block.slice(BEGIN_MARKER.length, block.length - END_MARKER.length)
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean)
    const secondLast = nonEmpty.length >= 2 ? nonEmpty[nonEmpty.length - 2] : ''

    variants[variant] = {
      bytes: lint.bytes,
      lines: lines.length,
      blockHash: sha256Short(block),
      prefixHash: sha256Short(prefix),
      hasBeginEnd: block.startsWith(BEGIN_MARKER) && block.endsWith(END_MARKER),
      hasNestedComment: inner.includes('<!--'),
      hasInvisibleUnicode: INVISIBLE_UNICODE_RE.test(inner),
      versionStampLastLine: /^\[memledger-rules:\s*v/.test(secondLast),
      lintOk: lint.ok,
      violationCount: lint.violations.length,
    }
  }

  const coreSpecs = buildToolSpecs({ mode: 'core' })
  const coreLint = lintCoreToolSpecs(coreSpecs)
  return {
    version,
    variants,
    coreTools: {
      count: coreSpecs.length,
      names: coreSpecs.map((s) => s.name),
      totalBytes: coreLint.totalBytes,
      capBytes: coreLint.capBytes,
      ok: coreLint.ok,
    },
  }
}

/**
 * Diff two injection snapshots point-by-point and return an array of drifted items.
 * Empty array means the injection surface contract is completely unchanged.
 */
export function diffInjectionSnapshots(prev, curr) {
  const drifts = []
  if (!prev || !curr) {
    return [{ field: 'snapshot', prev: Boolean(prev), curr: Boolean(curr) }]
  }
  for (const variant of VARIANTS) {
    const a = prev.variants?.[variant]
    const b = curr.variants?.[variant]
    if (!a || !b) {
      drifts.push({ field: `variants.${variant}`, prev: a, curr: b })
      continue
    }
    for (const key of ['prefixHash', 'hasBeginEnd', 'hasNestedComment', 'hasInvisibleUnicode', 'versionStampLastLine', 'lintOk']) {
      if (a[key] !== b[key]) {
        drifts.push({ field: `variants.${variant}.${key}`, prev: a[key], curr: b[key] })
      }
    }
  }
  if (prev.coreTools?.count !== curr.coreTools?.count) {
    drifts.push({ field: 'coreTools.count', prev: prev.coreTools?.count, curr: curr.coreTools?.count })
  }
  if (JSON.stringify(prev.coreTools?.names || []) !== JSON.stringify(curr.coreTools?.names || [])) {
    drifts.push({ field: 'coreTools.names', prev: prev.coreTools?.names, curr: curr.coreTools?.names })
  }
  if (prev.coreTools?.ok !== curr.coreTools?.ok) {
    drifts.push({ field: 'coreTools.ok', prev: prev.coreTools?.ok, curr: curr.coreTools?.ok })
  }
  return drifts
}
