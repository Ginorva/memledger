// citation.js — In-session citation tags (`L1`, `L2`, ...) for real adoption tracking (12-13 #3).
//
// Keeps a derived, session-scoped `tag -> entryId` registry in memory (never written
// to `docs/变更台账.md` so `approvedSha256` stays immutable).
// Separates `delivered` (exposed) and `expanded` (`detail=true`) from true `cited`
// signals recovered when the model actually cites a tag in its reply.

/**
 * Mint a short deterministic citation tag (`L1`, `L2`, ...) from a 0-based index.
 */
export function mintCiteTag(index) {
  const idx = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0
  return `L${idx + 1}`
}

/**
 * Extract valid `L<n>` citation tags from arbitrary text with strict word boundaries
 * so `LL1`, `BL1`, or `L1a` are never misparsed as `L1`.
 */
export function parseCiteTags(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const out = []
  const seen = new Set()
  const re = /(?<![A-Za-z0-9_])L(\d+)(?![A-Za-z0-9_])/gi
  let m
  while ((m = re.exec(text)) !== null) {
    const tag = `L${Number(m[1])}`
    if (!seen.has(tag)) {
      seen.add(tag)
      out.push(tag)
    }
  }
  return out
}

class CiteRegistry {
  constructor() {
    this._byRoot = new Map()
  }

  _key(root) {
    if (typeof root !== 'string' || root.length === 0) return '__default__'
    return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }

  _store(root) {
    const k = this._key(root)
    if (!this._byRoot.has(k)) {
      this._byRoot.set(k, { nextIdx: 0, byTag: new Map(), byEntryId: new Map() })
    }
    return this._byRoot.get(k)
  }

  /**
   * Assign deterministic citation tags for a single tool response.
   * Duplicate entry IDs within the same response receive the same tag.
   */
  mintForEntries(root, entries = []) {
    const store = this._store(root)
    const localTags = new Map()
    for (const entry of entries) {
      if (!entry?.id) continue
      if (localTags.has(entry.id)) continue
      let tag = store.byEntryId.get(entry.id)
      if (!tag) {
        tag = mintCiteTag(store.nextIdx)
        store.nextIdx += 1
        store.byEntryId.set(entry.id, tag)
      }
      store.byTag.set(tag, {
        tag,
        entryId: entry.id,
        title: String(entry.title || ''),
        status: String(entry.status || ''),
        anchor: String(entry.anchor || ''),
      })
      localTags.set(entry.id, tag)
    }
    return localTags
  }

  resolve(root, rawTags = []) {
    const store = this._store(root)
    const inputList = Array.isArray(rawTags)
      ? rawTags.flatMap((t) => parseCiteTags(String(t ?? '')))
      : parseCiteTags(String(rawTags ?? ''))
    const cited = []
    const uncited = []
    const seen = new Set()
    for (const tag of inputList) {
      if (seen.has(tag)) continue
      seen.add(tag)
      const rec = store.byTag.get(tag)
      if (rec) cited.push({ ...rec })
      else uncited.push(tag)
    }
    return { cited, uncited }
  }

  clear(root) {
    this._byRoot.delete(this._key(root))
  }
}

export const citeRegistry = new CiteRegistry()
