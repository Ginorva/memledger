// machine-verify.js — Zero-human deterministic verification & sidecar trust store.
//
// Keeps `docs/变更台账.md` and `canonicalEntryHash` 100% intact (never mutating
// ledger content fields in place) while recording cryptographic machine-verified
// receipts in `docs/.memledger/machine-verified.json` and anchor rename aliases
// in `docs/.memledger/anchor-aliases.json`.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalEntryHash } from './entry-hash.js'
import { anchorPathsOf, normalizePath, samePath } from './anchors.js'
import { hasProbe } from './fact-claims.js'
import { liveEntries } from './supersede.js'
import { coverRootPath, listSuites, loadSuite, runCommand, unsafeReason } from './suite.js'
import { REVOKED_STATUSES } from './schema.js'
import { clipCounted } from './text-util.js'
import { resolveStorageRoot } from './vault.js'

export const MACHINE_VERIFIED_RELATIVE = join('docs', '.memledger', 'machine-verified.json')
export const ANCHOR_ALIASES_RELATIVE = join('docs', '.memledger', 'anchor-aliases.json')
export const PROMOTIONS_RELATIVE = join('docs', '.memledger', 'promotions.jsonl')

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonSafe(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8')
}

export function machineVerifiedPathOf(root) {
  return join(resolveStorageRoot(root), MACHINE_VERIFIED_RELATIVE)
}

export function anchorAliasesPathOf(root) {
  return join(resolveStorageRoot(root), ANCHOR_ALIASES_RELATIVE)
}

export function readMachineVerified(root) {
  const out = new Map()
  if (!root || typeof root !== 'string') return out
  const data = readJsonSafe(machineVerifiedPathOf(root), { version: 1, entries: {} })
  const map = data?.entries && typeof data.entries === 'object' ? data.entries : {}
  for (const [id, rec] of Object.entries(map)) {
    if (rec && typeof rec === 'object' && typeof rec.sha256 === 'string') {
      out.set(id, rec)
    }
  }
  return out
}

export function writeMachineVerified(root, entry, meta = {}) {
  if (!root || typeof root !== 'string' || !entry?.id) return null
  if (entry.approval === 'rejected') return null
  const filePath = machineVerifiedPathOf(root)
  const data = readJsonSafe(filePath, { version: 1, entries: {} })
  if (!data.entries || typeof data.entries !== 'object') data.entries = {}

  const sha256 = canonicalEntryHash(entry)
  const now = new Date().toISOString()
  const promotedStatus = typeof meta.promotedStatus === 'string' && meta.promotedStatus
    ? meta.promotedStatus
    : ''
  const record = {
    sha256,
    verifiedBy: String(meta.verifiedBy || 'probe'),
    verifiedAt: now,
    evidence: clipCounted(meta.evidence || '', 240),
    ...(promotedStatus ? { promotedStatus } : {}),
  }
  data.version = 1
  data.entries[entry.id] = record
  writeJsonSafe(filePath, data)

  if (promotedStatus && entry.status && entry.status !== promotedStatus) {
    const promoPath = join(resolveStorageRoot(root), PROMOTIONS_RELATIVE)
    mkdirSync(dirname(promoPath), { recursive: true })
    appendFileSync(promoPath, JSON.stringify({
      entryId: entry.id,
      fromStatus: entry.status,
      toStatus: promotedStatus,
      verifiedBy: record.verifiedBy,
      evidence: record.evidence,
      sha256,
      at: now,
    }) + '\n', 'utf-8')
  }
  return record
}

export function pruneStaleMachineVerified(root, entries = []) {
  if (!root || typeof root !== 'string') return { checked: 0, staleIds: [] }
  const filePath = machineVerifiedPathOf(root)
  if (!existsSync(filePath)) return { checked: 0, staleIds: [] }
  const data = readJsonSafe(filePath, { version: 1, entries: {} })
  const byId = new Map((entries || []).map((e) => [e.id, e]))
  const staleIds = []
  let checked = 0
  for (const [id, rec] of Object.entries(data.entries || {})) {
    checked += 1
    const entry = byId.get(id)
    if (!entry || entry.approval === 'rejected' || canonicalEntryHash(entry) !== rec?.sha256) {
      staleIds.push(id)
      delete data.entries[id]
    }
  }
  if (staleIds.length > 0) {
    writeJsonSafe(filePath, data)
  }
  return { checked, staleIds }
}

const RUNNABLE_CMD_HEAD_RE = /^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:node|npm|npx|pnpm|yarn|bun|python3?|pytest|git|go|cargo|bash|sh|pwsh|powershell|curl|ssh|systemctl|psql|tsc|eslint|vitest|jest)\b/i

/**
 * Extract a single sandbox-safe runnable probe command from `entry.probe` or `entry.verify`.
 * Strips trailing `# comment` explanations before checking shell metacharacters,
 * and rejects natural-language prose (e.g. "本地 node 验证...") that mentions a binary name.
 */
export function extractRunnableProbe(entry) {
  if (!entry || typeof entry !== 'object') return ''
  const rawProbe = typeof entry.probe === 'string' ? entry.probe.trim() : ''
  const rawVerify = typeof entry.verify === 'string' ? entry.verify.trim() : ''
  const candidates = []
  if (rawProbe) candidates.push(rawProbe)
  if (rawVerify && hasProbe(rawVerify)) candidates.push(rawVerify)

  for (const raw of candidates) {
    const firstLine = raw.split(/\r?\n/)[0].trim()
    const stripped = firstLine.replace(/\s+#.*$/, '').trim()
    if (!stripped) continue
    if (!RUNNABLE_CMD_HEAD_RE.test(stripped)) continue
    const unquoted = stripped.replace(/"[^"]*"|'[^']*'/g, '')
    if (/[\u4e00-\u9fff]/.test(unquoted)) continue
    if (unsafeReason(stripped) === '') return stripped
  }
  return ''
}

export async function runEntryProbe(root, entry) {
  const cmd = extractRunnableProbe(entry)
  if (!cmd) {
    return { ok: false, skipped: true, entryId: entry?.id || '', reason: 'no-runnable-probe' }
  }
  const res = await runCommand(cmd, root, {
    captureRoot: join(resolveStorageRoot(root), 'docs', '.memledger-capture'),
    timeoutMs: 30_000,
  })
  if (res.exitCode === 0 && !res.timedOut && !res.error) {
    const rec = writeMachineVerified(root, entry, {
      verifiedBy: 'probe',
      evidence: cmd,
      promotedStatus: entry.status === '待验证' ? '已落地' : '',
    })
    return {
      ok: true,
      entryId: entry.id,
      command: cmd,
      ms: res.ms,
      record: rec,
    }
  }
  return {
    ok: false,
    skipped: false,
    entryId: entry.id,
    command: cmd,
    exitCode: res.exitCode,
    ms: res.ms,
    error: res.error || String(res.stderr || res.stdout || '').slice(0, 200),
  }
}

/**
 * Automatically mint machine-verified receipts for live entries whose anchor
 * is covered exclusively by passing cases in a `ledger_suite` run.
 */
export function syncMachineVerifiedFromSuite(root, runRecord, entries = []) {
  if (!root || !runRecord || !Array.isArray(runRecord.cases) || runRecord.cases.length === 0) {
    return []
  }
  const suite = loadSuite(root, runRecord.program)
  if (!suite || !Array.isArray(suite.cases)) return []

  const caseById = new Map(suite.cases.map((c) => [c.id, c]))
  const passedCovers = []
  const failedCovers = []
  for (const rc of runRecord.cases) {
    const def = caseById.get(rc.id)
    if (!def || def.status === 'retired') continue
    const covs = def.covers.map((c) => coverRootPath(runRecord.program, c)).filter(Boolean)
    if (rc.ok) passedCovers.push(...covs)
    else failedCovers.push(...covs)
  }
  if (passedCovers.length === 0) return []

  const verifiedIds = []
  for (const entry of liveEntries(entries)) {
    if (entry.approval === 'rejected' || REVOKED_STATUSES.has(entry.status)) continue
    const paths = anchorPathsOf(entry.anchor)
    if (paths.length === 0) continue
    const hitPass = paths.some((p) => passedCovers.some((cp) => samePath(cp, p)))
    if (!hitPass) continue
    const hitFail = paths.some((p) => failedCovers.some((fp) => samePath(fp, p)))
    if (hitFail) continue

    const rec = writeMachineVerified(root, entry, {
      verifiedBy: 'suite',
      evidence: `${runRecord.program} (${runRecord.passed}/${runRecord.total}, ${runRecord.score}分)`,
      promotedStatus: entry.status === '待验证' ? '已落地' : '',
    })
    if (rec) verifiedIds.push(entry.id)
  }
  return verifiedIds
}

/**
 * Promote/verify matching `待验证` or `pending` entries when a command tool
 * finishes with exitCode === 0 (e.g. `node test/foo-smoke.mjs` or suite run cmd).
 */
export function promoteEntriesFromSuccessCommand(root, { command = '', entries = [] } = {}) {
  const normCmd = String(command ?? '').trim().toLowerCase().replace(/\\/g, '/')
  if (!normCmd) return []

  const suites = listSuites(root)
  const matchingSuiteCovers = []
  for (const suite of suites) {
    for (const c of suite.cases) {
      if (c.status === 'retired') continue
      const runStr = String(c.run ?? '').trim().toLowerCase().replace(/\\/g, '/')
      if (runStr && (normCmd === runStr || normCmd.includes(runStr))) {
        for (const cov of c.covers) {
          const p = coverRootPath(suite.program, cov)
          if (p) matchingSuiteCovers.push({ program: suite.program, caseId: c.id, path: p })
        }
      }
    }
  }

  const promoted = []
  for (const entry of liveEntries(entries)) {
    if (entry.approval === 'rejected' || REVOKED_STATUSES.has(entry.status)) continue
    const needsCheck = entry.status === '待验证' || entry.status === '进行中' || !entry.approval || entry.approval === 'pending'
    if (!needsCheck) continue

    let matchedBy = ''
    const probe = extractRunnableProbe(entry)
    if (probe) {
      const normProbe = probe.toLowerCase().replace(/\\/g, '/')
      if (normCmd === normProbe || normCmd.includes(normProbe)) {
        matchedBy = 'probe'
      }
    }
    if (!matchedBy && matchingSuiteCovers.length > 0) {
      const paths = anchorPathsOf(entry.anchor)
      const hit = matchingSuiteCovers.find((sc) => paths.some((p) => samePath(sc.path, p)))
      if (hit) matchedBy = `suite:${hit.program}/${hit.caseId}`
    }
    if (!matchedBy) continue

    const toStatus = entry.status === '待验证' ? '已落地' : ''
    const rec = writeMachineVerified(root, entry, {
      verifiedBy: 'test-hook',
      evidence: `${matchedBy}: ${command.slice(0, 120)}`,
      promotedStatus: toStatus,
    })
    if (rec) {
      promoted.push({
        entryId: entry.id,
        fromStatus: entry.status,
        toStatus: toStatus || entry.status,
        verifiedBy: 'test-hook',
      })
    }
  }
  return promoted
}

export function readAnchorAliases(root) {
  const out = new Map()
  if (!root || typeof root !== 'string') return out
  const data = readJsonSafe(anchorAliasesPathOf(root), { version: 1, aliases: {} })
  const raw = data?.aliases && typeof data.aliases === 'object' ? data.aliases : {}
  for (const [oldAnchor, info] of Object.entries(raw)) {
    if (info && typeof info.to === 'string' && info.to.trim()) {
      out.set(oldAnchor, info)
    }
  }
  return out
}

export function writeAnchorAlias(root, oldAnchor, newAnchor, method = 'ast-nearest') {
  if (!root || !oldAnchor || !newAnchor) return null
  const filePath = anchorAliasesPathOf(root)
  const data = readJsonSafe(filePath, { version: 1, aliases: {} })
  if (!data.aliases || typeof data.aliases !== 'object') data.aliases = {}
  const rec = {
    to: normalizePath(newAnchor.split('::')[0]) + (newAnchor.includes('::') ? '::' + newAnchor.split('::').slice(1).join('::') : ''),
    detectedAt: new Date().toISOString(),
    method,
  }
  data.version = 1
  data.aliases[oldAnchor] = rec
  writeJsonSafe(filePath, data)
  return rec
}
