// idempotency.js — Two-phase caller idempotency key store (#8, #11, #14).
//
// Implements `reserve → execute → commit` (plus rollback/release on failure) inside a
// bounded JSON store (`docs/.memledger/idempotency.json`, MAX_KEYS=500).
// Guarantees:
//   - Same key + same payloadHash + committed -> `{ status: 'replay', entryId }`
//   - Same key + different payloadHash        -> `{ status: 'conflict', existingEntryId }`
//   - Same key + active reserved row          -> `{ status: 'in-flight', startedAt }`
//   - Releasing a failed reserve never leaves a phantom committed entry.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { resolveStorageRoot } from './vault.js'

export const IDEMPOTENCY_RELATIVE = join('docs', '.memledger', 'idempotency.json')
export const MAX_IDEMPOTENCY_KEYS = 500
const DEFAULT_RESERVE_TTL_MS = 60_000

export function idempotencyPathOf(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), IDEMPOTENCY_RELATIVE)
}

export function loadIdempotencyStore(workspaceRoot) {
  const p = idempotencyPathOf(workspaceRoot)
  if (!existsSync(p)) return { version: 1, keys: {} }
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8'))
    if (parsed && typeof parsed.keys === 'object' && parsed.keys !== null) {
      return { version: 1, keys: parsed.keys }
    }
  } catch { /* fall through to empty store */ }
  return { version: 1, keys: {} }
}

function saveIdempotencyStore(workspaceRoot, store, maxKeys = MAX_IDEMPOTENCY_KEYS) {
  const cap = Number.isFinite(maxKeys) && maxKeys > 0 ? Math.floor(maxKeys) : MAX_IDEMPOTENCY_KEYS
  const entries = Object.entries(store.keys || {})
  if (entries.length > cap) {
    // Prefer keeping committed entries over expired reserved ones; evict oldest first.
    entries.sort((a, b) => {
      const ca = a[1]?.status === 'committed' ? 1 : 0
      const cb = b[1]?.status === 'committed' ? 1 : 0
      if (ca !== cb) return ca - cb
      return (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0)
    })
    const kept = entries.slice(entries.length - cap)
    store = { version: 1, keys: Object.fromEntries(kept) }
  }
  const p = idempotencyPathOf(workspaceRoot)
  const dir = dirname(p)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileAtomic(p, JSON.stringify(store, null, 2) + '\n')
  return store
}

/**
 * Phase 1: Reserve an idempotency key before executing the write.
 */
export function reserveIdempotencyKey(workspaceRoot, key, payloadHash, options = {}) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey) return { status: 'skip' }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_RESERVE_TTL_MS
  const store = loadIdempotencyStore(workspaceRoot)
  const existing = store.keys[cleanKey]

  if (existing) {
    if (existing.payloadHash && payloadHash && existing.payloadHash !== payloadHash) {
      return {
        status: 'conflict',
        key: cleanKey,
        existingEntryId: existing.entryId || '',
        reason: `幂等键 "${cleanKey}" 已用于条目 ${existing.entryId || '（写入中）'} 且内容哈希不同`,
      }
    }
    if (existing.status === 'committed') {
      return {
        status: 'replay',
        key: cleanKey,
        entryId: existing.entryId || '',
        committedAt: existing.committedAt || null,
      }
    }
    if (existing.status === 'reserved' && nowMs - (existing.startedAt || 0) < ttlMs) {
      return {
        status: 'in-flight',
        key: cleanKey,
        startedAt: existing.startedAt || null,
      }
    }
  }

  store.keys[cleanKey] = {
    status: 'reserved',
    payloadHash: String(payloadHash || ''),
    entryId: String(options.entryId || ''),
    startedAt: nowMs,
    updatedAt: nowMs,
  }
  saveIdempotencyStore(workspaceRoot, store, options.maxKeys)
  return { status: 'reserved', key: cleanKey }
}

/**
 * Phase 2: Mark a reserved key as durably committed after read-back verification succeeds.
 */
export function commitIdempotencyKey(workspaceRoot, key, entryId, payloadHash, options = {}) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey) return { ok: false, reason: 'empty-key' }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const store = loadIdempotencyStore(workspaceRoot)
  store.keys[cleanKey] = {
    status: 'committed',
    payloadHash: String(payloadHash || store.keys[cleanKey]?.payloadHash || ''),
    entryId: String(entryId || ''),
    startedAt: store.keys[cleanKey]?.startedAt || nowMs,
    committedAt: nowMs,
    updatedAt: nowMs,
  }
  saveIdempotencyStore(workspaceRoot, store, options.maxKeys)
  return { ok: true, key: cleanKey, entryId: String(entryId || '') }
}

/**
 * Rollback a reserved (uncommitted) key when the underlying write fails.
 */
export function releaseIdempotencyKey(workspaceRoot, key) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey) return false
  const store = loadIdempotencyStore(workspaceRoot)
  const existing = store.keys[cleanKey]
  if (!existing || existing.status === 'committed') return false
  delete store.keys[cleanKey]
  saveIdempotencyStore(workspaceRoot, store)
  return true
}
