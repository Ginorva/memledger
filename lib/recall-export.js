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
  return entries.map((e) => {
    const anchor = sanitizeAnchor(e.anchor)
    const signals = Array.isArray(e.signals) ? e.signals : []
    const authority = e.authority || 'agent'
    const contract = e.contract || 'best-effort'
    const approvalEval = evaluateApproval(e)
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
        why: e.why || '',
        tradeoff: e.tradeoff || '',
        verify: e.verify || '',
        requirement: e.requirement || '',
        source: e.source || '主台账',
      },
    }
  })
}

export function renderRecallExportMarkdown(records) {
  const lines = [
    '# MemLedger 记忆导出（只读召回视图）',
    '',
    '> 由 MemLedger 自动派生自 `docs/变更台账.md`（已折叠被取代条目，锚点不含行号）。',
    '> 供 `dsh-recall-rebuild` 等 `kind:\'markdown\'` 召回源直接读取；请勿手工编辑。',
    '',
  ]
  for (const r of records) {
    lines.push(`## ${r.id} · ${r.title}`)
    lines.push(`- status: ${r.meta.status}`)
    lines.push(`- type: ${r.meta.type}`)
    lines.push(`- authority: ${r.meta.authority}`)
    lines.push(`- contract: ${r.meta.contract}`)
    lines.push(`- anchor: ${r.meta.anchor}`)
    lines.push(`- date: ${r.meta.date}`)
    lines.push(`- commit: ${r.meta.commit || '无'}`)
    if (r.meta.signals.length > 0) {
      lines.push(`- signals: ${r.meta.signals.join(', ')}`)
    }
    lines.push('')
    lines.push(r.text)
    lines.push('')
  }
  return lines.join('\n')
}

export function renderRecallExportJsonl(records) {
  return records
    .map((r) => JSON.stringify({
      id: r.id,
      title: r.title,
      status: r.meta.status,
      type: r.meta.type,
      authority: r.meta.authority,
      approval: r.meta.approval,
      archived: r.meta.archived,
      contract: r.meta.contract,
      anchor: r.meta.anchor,
      date: r.meta.date,
      why: r.meta.why,
      tradeoff: r.meta.tradeoff,
      verify: r.meta.verify,
      signals: r.meta.signals,
      source: r.meta.source,
    }))
    .join('\n') + (records.length > 0 ? '\n' : '')
}

export function writeRecallExport(root) {
  const outPath = join(root, RECALL_EXPORT_RELATIVE)
  const jsonlPath = join(root, RECALL_JSONL_RELATIVE)
  const dir = dirname(outPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  const records = buildRecallExportEntries(root)
  const markdown = renderRecallExportMarkdown(records)
  const jsonl = renderRecallExportJsonl(records)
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
  const outPath = join(root, RECALL_EXPORT_RELATIVE)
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
