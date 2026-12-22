// supersede.js — one live version per anchor key.
//
// The ledger is append-only, so a symbol tuned three times keeps three entries.
// Keeping all three is the point (each round explains itself), but surfacing all
// three is noise: ledger_check would answer one question with three verdicts.
// This module derives which entry is live for an anchor key, without rewriting
// any history.
//
// Two sources of supersession:
//  * derived — two 已落地 entries share the same `anchor path::symbol`; the later
//    id wins (ids are date+sequence, so lexical order is chronological). This is
//    the common case and needs no discipline from anyone writing entries.
//  * explicit — an entry names `取代: CL-…` after a refactor moved the symbol.
//    Only a human (or a careful agent) can know that two different anchors mean
//    one thing, so this one is opt-in.

import { anchorPathsOf, symbolOf } from './anchors.js'
import { authorityRank, normalizeScope, scopeKeysOf } from './schema.js'
import { compareDay } from './time-util.js'

/**
 * 「结案 CL-…」的正文约定。
 *
 * 为什么用正文而不是新增一个工具参数：工具定义有**prompt 预算的棘轮**
 * （见 test/budget-smoke.mjs：每加一个字都要从别处省），而"显式废掉一条旧结论"
 * 这个能力早就在被使用（各项目都在正文里写「结案 CL-x」）。让工具认这个约定，
 * 比给它开一个新参数便宜得多，也不改变写作者的用法。
 */
const CLOSE_RE = /结案\s*(CL-\d{8}-\d+)/g

/** 正文里点名被结案的条目 id。 */
export function supersededIdsInText(text) {
  const out = []
  for (const match of String(text ?? '').matchAll(CLOSE_RE)) {
    if (!out.includes(match[1])) out.push(match[1])
  }
  return out
}

/** Stable identity of the code a landed entry claims to cover. */
export function anchorKeyOf(entry) {
  const raw = typeof entry?.anchor === 'string' ? entry.anchor : ''
  if (!raw) return ''
  const path = anchorPathsOf(raw)[0]
  if (!path) return ''
  return `${path}::${symbolOf(raw)}`
}

/**
 * Composite key that distinguishes entries from different ledgers even when
 * they share the same CL id (each sub-ledger may use independent numbering).
 * Within a single ledger (source is falsy) the key is just the id.
 */
export function entryKey(entry) {
  return entry.source ? `${entry.source}\0${entry.id}` : entry.id
}

/**
 * Map of superseded entry key → the key that replaced it (resolved to the
 * ultimate live entry, so chains never point at a dead link).
 *
 * Returns a **key-based** Map. Call `isSuperseded(entry)` on the returned
 * helper instead of raw `.has(entry.id)` — that helper resolves the source-
 * aware composite key automatically.
 */
export function supersessionMap(entries) {
  const byKey = new Map(entries.map((entry) => [entryKey(entry), entry]))
  const supersededBy = new Map()

  for (const entry of entries) {
    const entryAuth = authorityRank(entry.authority || 'agent')
    const target = entry.supersedes
    if (target) {
      // Explicit supersede targets are bare CL ids.  They only apply WITHIN
      // the same source ledger — otherwise CL-01 in ledger A would kill the
      // identically-numbered CL-01 in ledger B.
      const targetKey = entry.source ? `${entry.source}\0${target}` : target
      const targetEntry = byKey.get(targetKey)
      // Lower-authority entries may never retire higher-authority entries.
      if (targetEntry && !supersededBy.has(targetKey) && entryAuth >= authorityRank(targetEntry.authority || 'agent')) {
        supersededBy.set(targetKey, entryKey(entry))
      }
    }
    // 正文约定：「结案 CL-…」也算显式取代（写作者的老习惯，见 CLOSE_RE 注释）
    for (const id of supersededIdsInText(`${entry.title ?? ''}\n${entry.why ?? ''}\n${entry.change ?? ''}`)) {
      const closedKey = entry.source ? `${entry.source}\0${id}` : id
      const closedEntry = byKey.get(closedKey)
      if (closedEntry && !supersededBy.has(closedKey) && entryAuth >= authorityRank(closedEntry.authority || 'agent')) {
        supersededBy.set(closedKey, entryKey(entry))
      }
    }
  }

  // Derived supersession: same anchor key AND same source ledger.
  const groups = new Map()
  for (const entry of entries) {
    if (entry.status !== '已落地') continue
    const aKey = anchorKeyOf(entry)
    if (!aKey) continue
    // Source-scoped grouping: entries from different ledgers never supersede
    // each other, even if they happen to touch the same file::symbol.
    const groupKey = `${entry.source || ''}\0${aKey}`
    if (!groups.has(groupKey)) groups.set(groupKey, [])
    groups.get(groupKey).push(entry)
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const hasExplicitEffective = list.some((e) => typeof e.effectiveFrom === 'string' && e.effectiveFrom.length > 0)
    list.sort((a, b) => {
      if (hasExplicitEffective) {
        const cmp = compareDay(a.effectiveFrom || a.date || '', b.effectiveFrom || b.date || '')
        if (cmp !== 0) return cmp
      }
      return a.id.localeCompare(b.id)
    })
    const latest = list[list.length - 1]
    const latestKey = entryKey(latest)
    const latestAuth = authorityRank(latest.authority || 'agent')
    for (const older of list.slice(0, -1)) {
      const olderKey = entryKey(older)
      // Guard 1: lower authority never auto-supersedes higher authority.
      if (latestAuth < authorityRank(older.authority || 'agent')) continue
      // Guard 2: conflicting `决策` entries (different why, neither explicitly superseded,
      // or explicitly marked conflict) must both stay visible instead of silently folding.
      if (older.conflict || latest.conflict) continue
      if (
        older.type === '决策' &&
        latest.type === '决策' &&
        String(older.why ?? '').trim() !== String(latest.why ?? '').trim()
      ) {
        continue
      }
      // Explicit links win over the derivation.
      if (!supersededBy.has(olderKey)) supersededBy.set(olderKey, latestKey)
    }
  }

  // Collapse multi-hop chains (A ← B ← C) to the live tip.
  for (const key of [...supersededBy.keys()]) {
    let cursor = supersededBy.get(key)
    const seen = new Set([key])
    while (supersededBy.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor)
      cursor = supersededBy.get(cursor)
    }
    supersededBy.set(key, cursor)
  }

  // Expose a helper that resolves the composite key for external callers.
  supersededBy._entryKey = entryKey
  return supersededBy
}

/**
 * Reverse of `supersessionMap`: maps each live successor's composite `entryKey`
 * to the sorted list of predecessor entry IDs it superseded (bidirectional link).
 */
export function supersedesMap(entries = []) {
  const supersededBy = supersessionMap(entries)
  const byKey = new Map()
  for (const e of entries) {
    if (e && typeof e === 'object') byKey.set(entryKey(e), e)
  }
  const out = new Map()
  for (const [oldKey, liveKey] of supersededBy.entries()) {
    const oldEntry = byKey.get(oldKey)
    const oldId = oldEntry?.id || oldKey.split('\0').pop() || oldKey
    if (!out.has(liveKey)) out.set(liveKey, [])
    const list = out.get(liveKey)
    if (!list.includes(oldId)) list.push(oldId)
  }
  for (const list of out.values()) list.sort()
  return out
}

/** Entries that are still the live record for their anchor key. */
export function liveEntries(entries) {
  const supersededBy = supersessionMap(entries)
  const ek = supersededBy._entryKey || entryKey
  return entries.filter((entry) => !supersededBy.has(ek(entry)))
}

/**
 * Detect unresolved anchor conflicts among live entries:
 * two live `决策` entries on the same anchorKey with different `why`,
 * or entries explicitly flagged `conflict: true`.
 * Returns a Set of `entryKey(entry)` that are in conflict.
 */
export function conflictingEntryKeys(entries) {
  const live = liveEntries(entries)
  const byAnchor = new Map()
  const out = new Set()
  for (const entry of live) {
    if (entry.conflict) out.add(entryKey(entry))
    const aKey = anchorKeyOf(entry)
    if (!aKey) continue
    const groupKey = `${entry.source || ''}\0${aKey}`
    if (!byAnchor.has(groupKey)) byAnchor.set(groupKey, [])
    byAnchor.get(groupKey).push(entry)
  }
  for (const group of byAnchor.values()) {
    if (group.length < 2) continue
    const decisions = group.filter((e) => e.type === '决策')
    if (decisions.length >= 2) {
      const whys = new Set(decisions.map((e) => String(e.why ?? '').trim()))
      if (whys.size > 1) {
        for (const d of decisions) out.add(entryKey(d))
      }
    }
  }
  return out
}

/**
 * Inherit parent scope on derivation (supersedes / archive) by taking the
 * intersection of policy keys (arXiv 2612.07857). Refuses widening.
 */
export function inheritScope(parentScope, childScope) {
  const pNorm = normalizeScope(parentScope)
  const cNorm = normalizeScope(childScope)
  const pKeys = pNorm ? scopeKeysOf({ scope: pNorm }) : []
  const cKeys = cNorm ? scopeKeysOf({ scope: cNorm }) : []

  // Parent is unrestricted -> child may freely narrow (or stay unrestricted)
  if (pKeys.length === 0) {
    return { ok: true, widened: false, scope: cNorm }
  }
  // Parent is restricted, child tries to become unrestricted (empty keys) -> widened!
  if (cKeys.length === 0) {
    return { ok: false, widened: true, reason: '父条目有作用域约束，派生条目不得清空作用域放宽权限' }
  }
  const pSet = new Set(pKeys)
  const extra = cKeys.filter((k) => !pSet.has(k))
  if (extra.length > 0) {
    return { ok: false, widened: true, extra, reason: `派生条目声明了父条目没有的作用域键：${extra.join(', ')}` }
  }
  const intersected = cKeys.filter((k) => pSet.has(k))
  const merged = {
    ...(cNorm?.role || pNorm?.role ? { role: cNorm?.role || pNorm?.role } : {}),
    ...(cNorm?.purpose || pNorm?.purpose ? { purpose: cNorm?.purpose || pNorm?.purpose } : {}),
    ...(cNorm?.consent || pNorm?.consent ? { consent: cNorm?.consent || pNorm?.consent } : {}),
    keys: intersected,
  }
  return { ok: true, widened: false, scope: merged }
}

/**
 * Return a Map of composite entryKey -> entry for unresolved conflict entries
 * (`conflictState === 'pending'`). Keeps `supersessionMap` untouched.
 */
export function conflictPendingMap(entries = []) {
  const out = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.conflictState === 'pending') {
      out.set(entryKey(entry), entry)
    }
  }
  return out
}
