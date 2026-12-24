// recall-export.js — read-only recall-surface export for DSH memory aggregators
// (e.g. dsh-recall-rebuild kind:'markdown' MemoryStore).
//
// Generates docs/记忆导出.md (one `##` section per live ledger entry, no line-number
// anchors) and structured `{ id, text, meta }` records for GET /api/memledger/recall-export.

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LedgerManager } from './ledger-manager.js'
import { hasLineNumberAnchor } from './anchors.js'
import { liveEntries } from './supersede.js'
import { ledgerPathOf } from './workspace-resolver.js'
import { evaluateApproval } from './approval.js'
import { evidenceGradeOf, normalizeScope } from './schema.js'
import { readMachineVerified } from './machine-verify.js'
import { coverageMap } from './suite.js'
import { escapeTemplateGroups, scanTemplateGroups } from './template-guard.js'
import { redactSecrets } from './redact.js'
import { detectSecrets, redactForExport } from './secret-scan.js'
import { statsRegistry } from './stats.js'
import { readChainRecords, verifyChain } from './ledger-chain.js'
import { readWorkspaceSecurityConfig, resolveStorageRoot } from './vault.js'

export const RECALL_EXPORT_RELATIVE = join('docs', '记忆导出.md')
export const RECALL_JSONL_RELATIVE = join('docs', '记忆导出.jsonl')

function sanitizeAnchor(anchor) {
  const raw = String(anchor ?? '').trim()
  if (!raw) return '无'
  if (!hasLineNumberAnchor(raw)) return raw
  // Strip legacy `:123` line-number suffixes on export so downstream recallers stay symbol-level.
  return raw.replace(/(\.[A-Za-z0-9]{1,8}):L?\d+(?:[-–]L?\d+)?/gi, '$1')
}

export function buildRecallExportEntries(root) {
  const manager = new LedgerManager(root)
  const entries = liveEntries(manager.readAllEntries())
  const primaryEntries = manager.readPrimaryEntries()
  const chainCheck = verifyChain(primaryEntries, readChainRecords(root))
  const mvMap = readMachineVerified(root)
  const covMap = coverageMap(root, primaryEntries)
  return entries.map((e) => {
    const anchor = sanitizeAnchor(e.anchor)
    const signals = Array.isArray(e.signals) ? e.signals : []
    const authority = e.authority || 'agent'
    const contract = e.contract || 'best-effort'
    const approvalEval = evaluateApproval(e, { machineVerified: mvMap.get(e.id) })
    const cov = covMap.get(e.id)
    const grade = evidenceGradeOf(e, {
      approvalEval,
      suiteCoveredPassed: Boolean(cov && cov.covered && cov.passed),
    })
    const normScope = normalizeScope(e.scope)
    const scopeMeta = normScope
      ? { ...normScope, unrestricted: normScope.keys.length === 0 }
      : { keys: [], unrestricted: true }
    const textParts = [
      `${e.id} [${e.status}] ${e.title}`,
      `anchor: ${anchor}`,
      `why: ${e.why || ''}`,
    ]
    if (e.tradeoff && e.tradeoff !== '无') textParts.push(`tradeoff: ${e.tradeoff}`)
    if (signals.length > 0) textParts.push(`signals: ${signals.join(', ')}`)
    return {
      id: e.id,
      title: e.title,
      text: textParts.join('\n'),
      meta: {
        status: e.status,
        type: e.type,
        anchor,
        signals,
        date: e.date || '',
        commit: e.commit || '',
        authority,
        approval: approvalEval.state,
        archived: Boolean(e.archived),
        contract,
        scope: scopeMeta,
        why: e.why || '',
        tradeoff: e.tradeoff || '',
        verify: e.verify || '',
        requirement: e.requirement || '',
        source: e.source || '主台账',
        occurredAt: e.occurredAt || e.date || '',
        effectiveFrom: e.effectiveFrom || e.date || '',
        evidenceGrade: grade,
        actor: e.actor || e.authoredBy || '',
        actorKind: e.actorKind || 'unknown',
        sessionId: e.sessionId || '',
        adoptedAt: e.adoptedAt || '',
        chainOk: chainCheck.ok,
        chainHead: chainCheck.head || '',
      },
    }
  })
}

export function renderRecallExportMarkdown(records, options = {}) {
  const includePrivateNet = options?.includePrivateNet === true
  const tmplFindings = scanTemplateGroups(records)
  const affectedCount = new Set(tmplFindings.map((f) => f.entryId)).size
  let neutralizedSecrets = 0
  const secretCategories = new Set()
  const guardExport = (val) => {
    const raw = String(val ?? '')
    const hits = detectSecrets(raw, { includePrivateNet })
    if (hits.length > 0) {
      neutralizedSecrets += hits.length
      for (const h of hits) secretCategories.add(h.category)
    }
    return escapeTemplateGroups(redactSecrets(redactForExport(raw, { includePrivateNet }), { redactPrivateNet: includePrivateNet }))
  }

  const bodyLines = []
  for (const r of records) {
    const safeTitle = guardExport(r.title)
    const safeText = guardExport(r.text)
    const safeSignals = (r.meta.signals || []).map((s) => guardExport(s))
    bodyLines.push(`## ${r.id} · ${safeTitle}`)
    bodyLines.push(`- status: ${r.meta.status}`)
    bodyLines.push(`- type: ${r.meta.type}`)
    bodyLines.push(`- authority: ${r.meta.authority}`)
    bodyLines.push(`- contract: ${r.meta.contract}`)
    bodyLines.push(`- evidenceGrade: ${r.meta.evidenceGrade}`)
    bodyLines.push(`- anchor: ${r.meta.anchor}`)
    bodyLines.push(`- date: ${r.meta.date}`)
    bodyLines.push(`- commit: ${r.meta.commit || '无'}`)
    if (safeSignals.length > 0) {
      bodyLines.push(`- signals: ${safeSignals.join(', ')}`)
    }
    bodyLines.push('')
    bodyLines.push(safeText)
    bodyLines.push('')
  }

  const lines = [
    '# MemLedger 记忆导出（只读召回视图）',
    '',
    '> 由 MemLedger 自动派生自 `docs/变更台账.md`（已折叠被取代条目，锚点不含行号）。',
    '> 供 `dsh-recall-rebuild` 等 `kind:\'markdown\'` 召回源直接读取；请勿手工编辑。',
    `> 模板变量体检：${affectedCount} 条条目含模板占位符，已安全转义`,
  ]
  if (neutralizedSecrets > 0) {
    lines.push(`> 凭据中和体检：本次导出中和了 ${neutralizedSecrets} 处疑似凭据（类别：${[...secretCategories].join('、')}），详情见 ledger_verify action=secrets`)
  }
  lines.push('')
  return [...lines, ...bodyLines].join('\n')
}

export function renderRecallExportJsonl(records, options = {}) {
  const includePrivateNet = options?.includePrivateNet === true
  const cleanStr = (v) => escapeTemplateGroups(redactSecrets(redactForExport(String(v ?? ''), { includePrivateNet }), { redactPrivateNet: includePrivateNet }))
  return records
    .map((r) => JSON.stringify({
      id: r.id,
      title: cleanStr(r.title),
      text: cleanStr(r.text),
      status: r.meta.status,
      type: r.meta.type,
      authority: r.meta.authority,
      approval: r.meta.approval,
      archived: r.meta.archived,
      contract: r.meta.contract,
      evidenceGrade: r.meta.evidenceGrade,
      scope: r.meta.scope,
      anchor: r.meta.anchor,
      date: r.meta.date,
      why: cleanStr(r.meta.why),
      tradeoff: cleanStr(r.meta.tradeoff),
      verify: cleanStr(r.meta.verify),
      signals: (r.meta.signals || []).map((s) => cleanStr(s)),
      source: r.meta.source,
    }))
    .join('\n') + (records.length > 0 ? '\n' : '')
}

export function writeRecallExport(root) {
  const storageRoot = resolveStorageRoot(root)
  const outPath = join(storageRoot, RECALL_EXPORT_RELATIVE)
  const jsonlPath = join(storageRoot, RECALL_JSONL_RELATIVE)
  const dir = dirname(outPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  const records = buildRecallExportEntries(root)
  const tmplHits = scanTemplateGroups(records)
  if (tmplHits.length > 0) {
    try { statsRegistry.get(root).recordTemplateEscaped(tmplHits.length) } catch { /* best-effort */ }
  }
  const secCfg = readWorkspaceSecurityConfig(root)
  const exportOpts = { includePrivateNet: secCfg.redactPrivateNet === true }
  const markdown = renderRecallExportMarkdown(records, exportOpts)
  const jsonl = renderRecallExportJsonl(records, exportOpts)
  writeFileSync(outPath, markdown, 'utf-8')
  writeFileSync(jsonlPath, jsonl, 'utf-8')
  return { ok: true, path: outPath, jsonlPath, count: records.length }
}

/**
 * Lazily write recall export if a ledger exists and export is absent or stale.
 */
export function ensureRecallExportFresh(root) {
  const ledgerPath = ledgerPathOf(root)
  if (!existsSync(ledgerPath)) return false
  const outPath = join(resolveStorageRoot(root), RECALL_EXPORT_RELATIVE)
  try {
    if (!existsSync(outPath)) {
      writeRecallExport(root)
      return true
    }
    const ledgerMtime = statSync(ledgerPath).mtimeMs
    const exportMtime = statSync(outPath).mtimeMs
    if (ledgerMtime > exportMtime) {
      writeRecallExport(root)
      return true
    }
  } catch {
    // best-effort export refresh
  }
  return false
}
