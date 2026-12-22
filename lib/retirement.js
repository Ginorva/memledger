// retirement.js — Reversible 14-day retirement event log (#5).
//
// Append-only sidecar (`docs/.memledger/retirements.jsonl`) so vanished evidence
// triggers a recoverable retirement event instead of silently deleting history.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageRoot } from './vault.js'

export const RETIREMENTS_RELATIVE = join('docs', '.memledger', 'retirements.jsonl')
export const DEFAULT_RETIRE_WINDOW_DAYS = 14
const DAY_MS = 86_400_000

function retirePathOf(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), RETIREMENTS_RELATIVE)
}

function appendEvent(workspaceRoot, event) {
  const p = retirePathOf(workspaceRoot)
  const dir = dirname(p)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  appendFileSync(p, JSON.stringify(event) + '\n', 'utf-8')
  return event
}

export function readRetirementEvents(workspaceRoot) {
  const p = retirePathOf(workspaceRoot)
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const ev = JSON.parse(trimmed)
      if (ev && typeof ev.entryId === 'string') out.push(ev)
    } catch { /* ignore malformed line */ }
  }
  return out
}

/**
 * Derive current retirement state for `entryId` from append-only events.
 * Returns `'active' | 'pending-retire' | 'retired'`.
 */
export function retirementStateOf(events, entryId, nowMs = Date.now()) {
  let last = null
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev?.entryId === entryId) last = ev
  }
  if (!last || last.action === 'restore') {
    return { state: 'active', restoreUntil: null, reason: '' }
  }
  if (last.action === 'finalize') {
    return { state: 'retired', restoreUntil: null, reason: last.reason || '' }
  }
  if (last.action === 'retire') {
    const until = Number.isFinite(last.restoreUntil) ? last.restoreUntil : 0
    if (nowMs <= until) {
      return { state: 'pending-retire', restoreUntil: until, reason: last.reason || '' }
    }
    return { state: 'retired', restoreUntil: until, reason: last.reason || '' }
  }
  return { state: 'active', restoreUntil: null, reason: '' }
}

/**
 * Begin a reversible retirement window (default 14 days).
 */
export function retireEntry(workspaceRoot, entryId, { reason = 'evidence-missing', days = DEFAULT_RETIRE_WINDOW_DAYS, actor = 'system', nowMs } = {}) {
  if (!entryId || typeof entryId !== 'string') {
    return { ok: false, reason: 'missing entryId' }
  }
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  const windowDays = Number.isFinite(days) && days >= 0 ? days : DEFAULT_RETIRE_WINDOW_DAYS
  const restoreUntil = now + windowDays * DAY_MS
  const event = appendEvent(workspaceRoot, {
    entryId,
    action: 'retire',
    reason: String(reason || ''),
    actor: String(actor || 'system'),
    ts: new Date(now).toISOString(),
    restoreUntil,
  })
  return { ok: true, state: 'pending-retire', event }
}

/**
 * Restore an entry during its reversible retirement window (or unconditionally with `force: true`).
 */
export function restoreEntry(workspaceRoot, entryId, { reason = 'evidence-restored', actor = 'operator', force = false, nowMs } = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  const current = retirementStateOf(readRetirementEvents(workspaceRoot), entryId, now)
  if (current.state === 'active') {
    return { ok: false, reason: 'entry is already active' }
  }
  if (current.state === 'retired' && !force) {
    return { ok: false, reason: 'retirement window expired; pass force=true to restore' }
  }
  const event = appendEvent(workspaceRoot, {
    entryId,
    action: 'restore',
    reason: String(reason || ''),
    actor: String(actor || 'operator'),
    ts: new Date(now).toISOString(),
  })
  return { ok: true, state: 'active', event }
}

export function listRetirements(workspaceRoot, nowMs = Date.now()) {
  const events = readRetirementEvents(workspaceRoot)
  const ids = [...new Set(events.map((e) => e.entryId))]
  const pending = []
  const retired = []
  for (const id of ids) {
    const info = retirementStateOf(events, id, nowMs)
    if (info.state === 'pending-retire') pending.push({ entryId: id, ...info })
    else if (info.state === 'retired') retired.push({ entryId: id, ...info })
  }
  return { pending, retired, eventsCount: events.length }
}
