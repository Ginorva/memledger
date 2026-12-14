// entry-hash.js — Deterministic canonical payload & SHA-256 digest for MemLedger entries.
// Extracted as a leaf module (depends only on node:crypto and schema.js) so both
// ledger-manager.js and approval.js can compute identical digests without circular imports.

import { createHash } from 'node:crypto'
import { normalizeScope } from './schema.js'

function cleanStr(val) {
  return String(val ?? '').trim()
}

function cleanList(arr) {
  if (!Array.isArray(arr)) return []
  return arr.map((s) => String(s).trim()).filter(Boolean)
}

/**
 * Deterministic canonical payload for SHA-256 content binding.
 * Excludes approval metadata itself, lineNo, source, pending receipts, and conflict flags.
 * Legacy entries without `scope` produce the exact byte-for-byte payload as v0.3.2.
 */
export function canonicalEntryPayload(entry = {}) {
  const payload = {
    id: cleanStr(entry.id),
    title: cleanStr(entry.title),
    date: cleanStr(entry.date),
    type: cleanStr(entry.type),
    status: cleanStr(entry.status),
    repo: cleanStr(entry.repo || '本仓'),
    requirement: cleanStr(entry.requirement),
    supersedes: cleanStr(entry.supersedes),
    authority: cleanStr(entry.authority),
    authoredBy: cleanStr(entry.authoredBy),
    authorSource: cleanStr(entry.authorSource),
    contract: cleanStr(entry.contract),
    precondition: cleanStr(entry.precondition),
    signals: cleanList(entry.signals),
    background: cleanStr(entry.background),
    change: cleanStr(entry.change),
    why: cleanStr(entry.why),
    tradeoff: cleanStr(entry.tradeoff || '无'),
    anchor: cleanStr(entry.anchor),
    commit: cleanStr(entry.commit || '无'),
    verify: cleanStr(entry.verify || '无'),
    probe: cleanStr(entry.probe),
    keywords: cleanList(entry.keywords),
  }
  const scope = normalizeScope(entry.scope)
  if (scope) {
    payload.scope = {
      ...(scope.role ? { role: scope.role } : {}),
      ...(scope.purpose ? { purpose: scope.purpose } : {}),
      ...(scope.consent ? { consent: scope.consent } : {}),
      keys: [...scope.keys].sort(),
    }
  }
  return payload
}

export function canonicalEntryHash(entry) {
  const payload = JSON.stringify(canonicalEntryPayload(entry))
  return createHash('sha256').update(payload, 'utf-8').digest('hex')
}
