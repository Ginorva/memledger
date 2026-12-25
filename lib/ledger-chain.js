// ledger-chain.js — Sidecar group-level integrity chain & replay verifier (12-10 #2 / 12-08 #3).
//
// Stores only metadata (`seq, entryId, contentSha256, chainHash, prevChainHash, at`)
// in `docs/变更台账.chain.jsonl` without touching `docs/变更台账.md` or
// `canonicalEntryPayload` so existing `approvedSha256` bindings stay valid.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalEntryHash } from './entry-hash.js'
import { anchorKeyOf } from './supersede.js'
import { resolveStorageRoot } from './vault.js'

export const CHAIN_RELATIVE = join('docs', '变更台账.chain.jsonl')

export function chainPathOf(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), CHAIN_RELATIVE)
}

/**
 * Compute the chained hash linking `entry`'s canonical digest to `prevChainHash`.
 */
export function chainHashOf(entry, prevChainHash = '') {
  const contentDigest = canonicalEntryHash(entry)
  return createHash('sha256')
    .update(`${String(prevChainHash || '')}|${contentDigest}`, 'utf-8')
    .digest('hex')
}

/**
 * Cluster entries related to `targetEntry` by shared anchor key or keywords
 * (arXiv 2612.13381 group-level attribution).
 */
export function groupOf(entries = [], targetEntry = null) {
  if (!targetEntry || !Array.isArray(entries)) return []
  const targetAnchorKey = anchorKeyOf(targetEntry)
  const targetKeywords = new Set(
    (Array.isArray(targetEntry.keywords) ? targetEntry.keywords : [])
      .map((k) => String(k).trim().toLowerCase())
      .filter(Boolean),
  )
  const ids = []
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    if (e.id === targetEntry.id) {
      ids.push(e.id)
      continue
    }
    const ak = anchorKeyOf(e)
    if (targetAnchorKey && ak && ak === targetAnchorKey) {
      ids.push(e.id)
      continue
    }
    const kws = Array.isArray(e.keywords) ? e.keywords : []
    if (kws.some((k) => targetKeywords.has(String(k).trim().toLowerCase()))) {
      ids.push(e.id)
    }
  }
  return ids
}

/**
 * Compute the expected chain rows and head hash over `entries`.
 */
export function computeChainHead(entries = []) {
  const rows = []
  let prev = ''
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const contentSha256 = canonicalEntryHash(entry)
    const chainHash = chainHashOf(entry, prev)
    rows.push({
      seq: i + 1,
      entryId: entry.id,
      contentSha256,
      chainHash,
      prevChainHash: prev,
    })
    prev = chainHash
  }
  return {
    head: prev,
    seq: rows.length,
    rows,
  }
}

export function readChainRecords(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return null
  const p = chainPathOf(workspaceRoot)
  if (!existsSync(p)) return null
  try {
    const raw = readFileSync(p, 'utf-8')
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      out.push(JSON.parse(t))
    }
    return out
  } catch {
    return null
  }
}

/**
 * Append a single metadata chain record to `docs/变更台账.chain.jsonl`.
 */
export function appendChainRecord(workspaceRoot, entry) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !entry?.id) return null
  const p = chainPathOf(workspaceRoot)
  const dir = dirname(p)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const existing = readChainRecords(workspaceRoot) ?? []
  const last = existing.length > 0 ? existing[existing.length - 1] : null
  const prevChainHash = last?.chainHash ?? ''
  const record = {
    seq: (last?.seq ?? 0) + 1,
    entryId: entry.id,
    contentSha256: canonicalEntryHash(entry),
    chainHash: chainHashOf(entry, prevChainHash),
    prevChainHash,
    at: new Date().toISOString(),
  }
  appendFileSync(p, JSON.stringify(record) + '\n', 'utf-8')
  return record
}

function entrySeqParts(id) {
  const m = /^CL-(\d{8})-(\d+)$/.exec(String(id ?? '').trim())
  return m ? { day: m[1], seq: Number(m[2]) } : null
}

function isLegacyPrefixEntry(entry, chainStartEntry) {
  if (!entry || !chainStartEntry) return false
  const eDate = String(entry.date ?? '').trim()
  const cDate = String(chainStartEntry.date ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(eDate) && /^\d{4}-\d{2}-\d{2}$/.test(cDate)) {
    if (eDate > cDate) return false
    if (eDate < cDate) return true
  }
  const eParts = entrySeqParts(entry.id)
  const cParts = entrySeqParts(chainStartEntry.id)
  if (eParts && cParts) {
    if (eParts.day !== cParts.day) return eParts.day < cParts.day
    return eParts.seq < cParts.seq
  }
  return false
}

/**
 * Verify chain integrity against primary `entries`. Fails closed when chain head
 * is unreadable/missing for a non-empty ledger or any link mismatches.
 */
export function verifyChain(entries = [], chainRows = null) {
  if (entries.length === 0) {
    if (Array.isArray(chainRows) && chainRows.length > 0) {
      return {
        ok: false,
        head: '',
        brokenAt: 0,
        brokenReason: 'entries-deleted-while-chain-nonempty',
        affectedGroup: chainRows.map((r) => r.entryId),
        legacyPrefixCount: 0,
        chainedCount: 0,
      }
    }
    return { ok: true, head: '', brokenAt: -1, brokenReason: '', affectedGroup: [], legacyPrefixCount: 0, chainedCount: 0 }
  }

  if (!Array.isArray(chainRows) || chainRows.length === 0) {
    return {
      ok: false,
      head: '',
      brokenAt: 0,
      brokenReason: 'missing-chain-head',
      affectedGroup: entries.map((e) => e.id),
      legacyPrefixCount: 0,
      chainedCount: 0,
    }
  }

  let startIdx = 0
  if (chainRows[0]?.entryId !== entries[0]?.id) {
    const firstChainId = chainRows[0]?.entryId
    const candidateIdx = typeof firstChainId === 'string' && firstChainId
      ? entries.findIndex((e) => e.id === firstChainId)
      : -1
    const isGenesisRow = chainRows[0]?.seq === 1 && (chainRows[0]?.prevChainHash ?? '') === ''
    const prefixEntries = candidateIdx > 0 ? entries.slice(0, candidateIdx) : []
    const chainStartEntry = candidateIdx > 0 ? entries[candidateIdx] : null
    const validLegacyPrefix =
      candidateIdx > 0 &&
      isGenesisRow &&
      prefixEntries.every((e) => isLegacyPrefixEntry(e, chainStartEntry))
    if (!validLegacyPrefix) {
      return {
        ok: false,
        head: '',
        brokenAt: 0,
        brokenReason: 'entry-sequence-mismatch',
        entryId: entries[0]?.id || '',
        affectedGroup: groupOf(entries, entries[0]),
        legacyPrefixCount: 0,
        chainedCount: 0,
      }
    }
    startIdx = candidateIdx
  }

  const chainedEntries = entries.slice(startIdx)
  let prev = ''
  const len = Math.min(chainedEntries.length, chainRows.length)
  for (let i = 0; i < len; i += 1) {
    const entry = chainedEntries[i]
    const row = chainRows[i]
    const expectedContent = canonicalEntryHash(entry)
    const expectedChain = chainHashOf(entry, prev)
    if (
      !row ||
      row.entryId !== entry.id ||
      row.prevChainHash !== prev ||
      row.contentSha256 !== expectedContent ||
      row.chainHash !== expectedChain
    ) {
      return {
        ok: false,
        head: prev,
        brokenAt: startIdx + i,
        brokenReason: row?.entryId !== entry.id ? 'entry-sequence-mismatch' : 'content-or-chain-hash-mismatch',
        entryId: entry.id,
        affectedGroup: groupOf(entries, entry),
        legacyPrefixCount: startIdx,
        chainedCount: i,
      }
    }
    prev = expectedChain
  }

  if (chainedEntries.length !== chainRows.length) {
    const extraEntry = chainedEntries[len] ?? chainedEntries[chainedEntries.length - 1]
    return {
      ok: false,
      head: prev,
      brokenAt: startIdx + len,
      brokenReason: chainedEntries.length > chainRows.length ? 'unrecorded-entry-appended' : 'entry-deleted-from-ledger',
      entryId: extraEntry?.id || chainRows[len]?.entryId || '',
      affectedGroup: extraEntry ? groupOf(entries, extraEntry) : chainRows.slice(len).map((r) => r.entryId),
      legacyPrefixCount: startIdx,
      chainedCount: len,
    }
  }

  return {
    ok: true,
    head: prev,
    brokenAt: -1,
    brokenReason: '',
    affectedGroup: [],
    legacyPrefixCount: startIdx,
    chainedCount: chainRows.length,
  }
}
