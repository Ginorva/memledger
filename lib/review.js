// review.js — Adversarial Review (Phase 2A): zero-bias falsification checks,
// configurable uncovered high-risk filtering, DSH/CLI read-only subagent
// dispatch, fresh-context review packet builder, and tamper-evident persistence.
//
// Defends against agents stopping at the "first plausible explanation" by
// validating causal consistency, anchor survival, historical contradictions,
// and reproducible verification backing in isolation.

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { anchorFreshness, anchorPathsOf, samePath, symbolOf } from './anchors.js'
import { canonicalEntryHash } from './entry-hash.js'
import { findConflictingEarlier } from './fact-claims.js'
import { clipCounted } from './text-util.js'
import { LedgerManager } from './ledger-manager.js'
import {
  extractRunnableProbe,
  machineVerifiedPathOf,
  readAnchorAliases,
  readMachineVerified,
  runEntryProbe,
  writeMachineVerified,
} from './machine-verify.js'
import { REVOKED_STATUSES } from './schema.js'
import { effectiveConfigFor } from './scoring.js'
import { statsRegistry } from './stats.js'
import { casesCovering } from './suite.js'
import { liveEntries } from './supersede.js'
import { resolveStorageRoot } from './vault.js'
import { isSafeGitRevision } from './scanner-git.js'

const execFileAsync = promisify(execFile)

export const REVIEWS_RELATIVE = join('docs', '.memledger', 'reviews.json')
const HIGH_RISK_TYPES = new Set(['修复', '重构', '部署', '决策'])

export function reviewsPathOf(root) {
  return join(resolveStorageRoot(root), REVIEWS_RELATIVE)
}

export function readAdversarialReviews(root) {
  const out = new Map()
  if (!root || typeof root !== 'string') return out
  const p = reviewsPathOf(root)
  if (!existsSync(p)) return out
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8'))
    const map = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {}
    for (const [id, rec] of Object.entries(map)) {
      if (rec && typeof rec === 'object' && typeof rec.verdict === 'string') {
        out.set(id, rec)
      }
    }
  } catch { /* ignore malformed reviews file */ }
  return out
}

function writeReviewsMap(root, entriesObj) {
  const p = reviewsPathOf(root)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify({ version: 1, entries: entriesObj }, null, 2) + '\n', 'utf-8')
}

function readAnchorSnippet(root, anchor) {
  const paths = anchorPathsOf(anchor)
  const sym = symbolOf(anchor)
  for (const rel of paths) {
    const abs = join(root, rel)
    if (!existsSync(abs)) continue
    try {
      const lines = readFileSync(abs, 'utf-8').split(/\r?\n/)
      let hitIdx = 0
      if (sym) {
        const cleanSym = sym.split('.').pop()
        const idx = lines.findIndex((l) => l.includes(cleanSym))
        if (idx >= 0) hitIdx = idx
      }
      const start = Math.max(0, hitIdx - 10)
      const end = Math.min(lines.length, start + 45)
      return clipCounted(lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n'), 1500)
    } catch { /* ignore */ }
  }
  return ''
}

function readGitDiffSnippet(root, entry) {
  const paths = anchorPathsOf(entry?.anchor)
  if (paths.length === 0) return ''
  const rev = String(entry?.commit ?? '').trim()
  if (rev && rev !== '无' && rev !== 'HEAD' && !isSafeGitRevision(rev)) return ''
  try {
    const args = rev && rev !== '无' && rev !== 'HEAD'
      ? ['show', '--unified=3', '--stat', rev, '--', ...paths]
      : ['log', '-n', '1', '-p', '--', ...paths]
    const out = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
    })
    return String(out || '').trim().slice(0, 2000)
  } catch {
    return ''
  }
}

function isHollowRationale(entry) {
  const why = String(entry?.why ?? '').trim()
  const title = String(entry?.title ?? '').trim()
  const change = String(entry?.change ?? '').trim()
  if (why.length < 8) return '「为什么」过于简短（<8字），不足以支撑因果归因'
  if (why === title || (change && why === change)) {
    return '「为什么」与标题/改动完全同义重复，未说明根因或权衡'
  }
  if (/^(?:自动记录|无|测试|修复|fixed|done)$/i.test(why)) {
    return '「为什么」为占位文本，缺少真实原因说明'
  }
  return ''
}

function revokeNonSuiteMachineVerify(root, entryId) {
  const mvPath = machineVerifiedPathOf(root)
  if (!existsSync(mvPath)) return
  try {
    const data = JSON.parse(readFileSync(mvPath, 'utf-8'))
    const rec = data?.entries?.[entryId]
    if (rec && rec.verifiedBy !== 'suite') {
      delete data.entries[entryId]
      writeFileSync(mvPath, JSON.stringify(data, null, 2) + '\n', 'utf-8')
    }
  } catch { /* best-effort */ }
}

export function recordAdversarialVerdict(root, entryOrId, { verdict, challenges = [], checks = {}, reviewer = 'adversarial-agent', score } = {}) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const entry = typeof entryOrId === 'string'
    ? primary.find((e) => e.id === entryOrId)
    : entryOrId
  if (!entry?.id) {
    return { ok: false, message: `未找到条目：${String(entryOrId)}` }
  }
  const normalizedVerdict = ['pass', 'challenged', 'needs-evidence', 'reject'].includes(verdict)
    ? (verdict === 'reject' ? 'challenged' : verdict)
    : 'needs-evidence'
  const cleanChallenges = Array.isArray(challenges) ? challenges.map((c) => String(c).trim()).filter(Boolean) : []

  const p = reviewsPathOf(root)
  let current = { version: 1, entries: {} }
  if (existsSync(p)) {
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf-8'))
      if (parsed && typeof parsed.entries === 'object') current = parsed
    } catch { /* start fresh */ }
  }

  const sha256 = canonicalEntryHash(entry)
  const record = {
    sha256,
    verdict: normalizedVerdict,
    score: Number.isFinite(score) ? score : (normalizedVerdict === 'pass' ? 100 : normalizedVerdict === 'needs-evidence' ? 60 : 25),
    challenges: cleanChallenges,
    checks,
    reviewer: String(reviewer || 'adversarial-agent'),
    reviewedAt: new Date().toISOString(),
  }
  current.entries[entry.id] = record
  writeReviewsMap(root, current.entries)

  if (normalizedVerdict === 'pass' && entry.approval !== 'rejected' && !REVOKED_STATUSES.has(entry.status)) {
    writeMachineVerified(root, entry, {
      verifiedBy: reviewer === 'deterministic' ? 'adversarial-check' : String(reviewer || 'adversarial-agent'),
      evidence: `review:${record.reviewer}`,
      promotedStatus: entry.status === '待验证' ? '已落地' : '',
    })
  } else if (normalizedVerdict === 'challenged') {
    revokeNonSuiteMachineVerify(root, entry.id)
  }

  try {
    statsRegistry.get(root).recordAdversarialReview({
      verdict: normalizedVerdict,
      subagent: String(reviewer || '').startsWith('subagent:') || String(reviewer || '').includes('subagent'),
    })
  } catch { /* stats are best-effort */ }

  return { ok: true, entryId: entry.id, ...record }
}

/**
 * Classify risk & contract-coverage status of a single entry for token-bounded
 * adversarial review triggering.
 */
export function classifyReviewRisk(root, entry, options = {}) {
  const primary = options.primaryEntries || new LedgerManager(root).readPrimaryEntries()
  const aliases = options.aliases || readAnchorAliases(root)
  const mvMap = options.mvMap || readMachineVerified(root)
  const paths = anchorPathsOf(entry?.anchor)
  const covering = paths.length > 0 ? casesCovering(root, paths) : []
  const hasAntibody = covering.some((c) => Number(c.case?.weight ?? 1) >= 5)
  const contractCovered = covering.length > 0
  const isRollbackWithoutAntibody = entry?.status === '已回退' && !hasAntibody
  const hasConflict = Boolean(entry?.conflict) || Boolean(findConflictingEarlier(primary, entry) && !entry?.supersedes)

  let fresh = paths.length > 0 ? anchorFreshness(root, entry.anchor, { commit: entry.commit }) : { state: 'none' }
  if ((fresh.state === 'renamed' || fresh.state === 'gone') && aliases.has(entry.anchor)) {
    const aliasFresh = anchorFreshness(root, aliases.get(entry.anchor).to, { commit: entry.commit })
    if (aliasFresh.state === 'alive') fresh = aliasFresh
  }
  const anchorDrifted = paths.length > 0 && fresh.state !== 'alive' && fresh.state !== 'unknown' && fresh.state !== 'none'
  const hollow = Boolean(isHollowRationale(entry))
  const hasProbeCmd = Boolean(extractRunnableProbe(entry))
  const hasSignals = Array.isArray(entry?.signals) && entry.signals.length > 0
  const mv = entry?.id ? mvMap.get(entry.id) : null
  const isMachineVerified = Boolean(mv && entry?.id && mv.sha256 === canonicalEntryHash(entry))
  const isUnverified = !isMachineVerified && (entry?.status === '待验证' || entry?.status === '进行中' || !entry?.approval || entry.approval === 'pending')

  const riskReasons = []
  if (isRollbackWithoutAntibody) riskReasons.push('rollback-without-antibody')
  if (hasConflict) riskReasons.push('conflict')
  if (hollow) riskReasons.push('hollow-rationale')
  if (anchorDrifted) riskReasons.push('anchor-drifted')
  if (HIGH_RISK_TYPES.has(entry?.type) && isUnverified) riskReasons.push('unverified-high-risk-change')
  if (entry?.contract === 'guaranteed' && isUnverified) riskReasons.push('guaranteed-unverified')
  if (['修复', '重构', '部署'].includes(entry?.type) && !contractCovered && !hasProbeCmd && !hasSignals) {
    riskReasons.push('missing-hard-evidence')
  }

  return {
    entryId: entry?.id || '',
    highRisk: riskReasons.length > 0,
    riskReasons,
    contractCovered,
    coveringCount: covering.length,
    hasAntibody,
    isRollbackWithoutAntibody,
    hasConflict,
  }
}

/**
 * Select entries eligible for adversarial review under configurable
 * `onlyHighRisk` and `uncoveredOnly` policies.
 */
export function selectAdversarialCandidates(root, options = {}) {
  const manager = new LedgerManager(root)
  const primary = options.primaryEntries || manager.readPrimaryEntries()
  const aliases = options.aliases || readAnchorAliases(root)
  const mvMap = options.mvMap || readMachineVerified(root)
  const reviewsMap = options.reviewsMap || readAdversarialReviews(root)
  const effCfg = effectiveConfigFor(root)

  const forceAll = options.all === true
  const onlyHighRisk = forceAll
    ? false
    : (typeof options.onlyHighRisk === 'boolean' ? options.onlyHighRisk : effCfg.reviewOnlyHighRisk)
  const uncoveredOnly = forceAll
    ? false
    : (typeof options.uncoveredOnly === 'boolean' ? options.uncoveredOnly : effCfg.reviewUncoveredOnly)

  const targetId = typeof options.entryId === 'string' ? options.entryId.trim() : ''
  const rawPool = targetId
    ? primary.filter((e) => e.id === targetId)
    : liveEntries(primary).filter((e) => {
        if (e.approval === 'rejected') return false
        if (e.status === '已废弃' || e.status === '搁置') return false
        if (e.status === '已回退') return true
        return e.status === '待验证' || e.status === '进行中' || !e.approval || e.approval === 'pending'
      })

  const candidates = []
  const skippedCovered = []
  const skippedLowRisk = []

  for (const entry of rawPool) {
    const hash = canonicalEntryHash(entry)
    const mv = mvMap.get(entry.id)
    if (!targetId && mv && mv.verifiedBy === 'suite' && mv.sha256 === hash) {
      skippedCovered.push({ entryId: entry.id, reason: 'suite-machine-verified' })
      continue
    }
    if (!targetId && options.force !== true) {
      const existingRev = reviewsMap.get(entry.id)
      if (existingRev && existingRev.sha256 === hash && existingRev.verdict === 'pass' && options.subagent !== true) {
        continue
      }
    }

    const risk = classifyReviewRisk(root, entry, { primaryEntries: primary, aliases, mvMap })
    if (!targetId) {
      if (uncoveredOnly && risk.contractCovered && !risk.isRollbackWithoutAntibody && !risk.hasConflict) {
        skippedCovered.push({ entryId: entry.id, reason: 'covered-by-contract', coveringCount: risk.coveringCount })
        continue
      }
      if (onlyHighRisk && !risk.highRisk) {
        skippedLowRisk.push({ entryId: entry.id, reason: 'low-risk' })
        continue
      }
    }
    candidates.push({ entry, risk })
  }

  return {
    policy: {
      onlyHighRisk,
      uncoveredOnly,
      subagent: typeof options.subagent === 'boolean' ? options.subagent : effCfg.reviewSubagent,
      runner: typeof options.runner === 'string' && options.runner ? options.runner : effCfg.reviewRunner,
      command: typeof options.command === 'string' ? options.command : effCfg.reviewCommand,
      maxPerRun: Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : effCfg.reviewMaxPerRun,
    },
    totalPending: rawPool.length,
    candidates,
    skippedCovered,
    skippedLowRisk,
  }
}

/**
 * Deterministic adversarial falsification check over a single entry.
 */
export async function runDeterministicReview(root, entry, options = {}) {
  const manager = new LedgerManager(root)
  const primary = options.primaryEntries || manager.readPrimaryEntries()
  const aliases = options.aliases || readAnchorAliases(root)
  const mvMap = options.mvMap || readMachineVerified(root)
  const challenges = []

  // 1. Anchor survival & alias check
  const paths = anchorPathsOf(entry.anchor)
  let fresh = anchorFreshness(root, entry.anchor, { commit: entry.commit })
  if ((fresh.state === 'renamed' || fresh.state === 'gone') && aliases.has(entry.anchor)) {
    const aliasFresh = anchorFreshness(root, aliases.get(entry.anchor).to, { commit: entry.commit })
    if (aliasFresh.state === 'alive') fresh = aliasFresh
  }
  const anchorOk = !paths.length || fresh.state === 'alive' || fresh.state === 'unknown' || fresh.state === 'none'
  if (!anchorOk) {
    challenges.push(`锚点已失效或漂移（state=${fresh.state}${fresh.nearestSymbol ? `，近似符号=${fresh.nearestSymbol}` : ''}）`)
  }

  // 2. Rationale falsification (anti-tautology / hollow why)
  const hollowReason = isHollowRationale(entry)
  if (hollowReason) {
    challenges.push(hollowReason)
  }

  // 3. Historical contradiction & revoked/shelved re-introduction check
  const earlierConflict = findConflictingEarlier(primary, entry)
  if (earlierConflict && !entry.supersedes) {
    challenges.push(`与更早条目 ${earlierConflict.id} 结论矛盾但未显式「结案 ${earlierConflict.id}」`)
  }
  const newKws = new Set((entry.keywords || []).map((k) => String(k).toLowerCase()))
  const unaddressedRevoked = primary.filter((e) => {
    if (e.id === entry.id || !REVOKED_STATUSES.has(e.status)) return false
    if (entry.supersedes === e.id) return false
    const sameAnchor = anchorPathsOf(e.anchor).some((p) => paths.some((np) => samePath(p, np)))
    const kwHit = Array.isArray(e.keywords) && e.keywords.some((k) => newKws.has(String(k).toLowerCase()))
    return sameAnchor || kwHit
  })
  if (unaddressedRevoked.length > 0 && !String(entry.tradeoff || '').includes('重启') && !entry.supersedes) {
    challenges.push(`触及已撤回/搁置条目 ${unaddressedRevoked[0].id}，但未说明是否满足其重启条件`)
  }

  // 4. Reproducible verification backing
  const covering = paths.length > 0 ? casesCovering(root, paths) : []
  const probeCmd = extractRunnableProbe(entry)
  const existingMv = mvMap.get(entry.id)
  let probeOk = Boolean(existingMv && existingMv.sha256 === canonicalEntryHash(entry))
  let probeRan = false
  if (!probeOk && probeCmd && options.runProbe !== false) {
    const pRes = await runEntryProbe(root, entry)
    probeRan = true
    if (pRes.ok) {
      probeOk = true
    } else if (!pRes.skipped) {
      challenges.push(`复核探针执行失败（${probeCmd}，exit=${pRes.exitCode ?? 'err'}）`)
    }
  }

  const requiresHardEvidence = ['修复', '重构', '部署'].includes(entry.type)
  const hasEvidence = covering.length > 0 || probeOk || (Array.isArray(entry.signals) && entry.signals.length > 0)
  let needsEvidence = false
  if (requiresHardEvidence && !hasEvidence) {
    needsEvidence = true
    challenges.push('缺少可复现验证证据（无契约用例覆盖、无通过探针且无故障信号）')
  }

  const hasFatalChallenge = !anchorOk || Boolean(hollowReason) || Boolean(earlierConflict && !entry.supersedes) || unaddressedRevoked.length > 0 || (probeRan && !probeOk)
  const verdict = hasFatalChallenge
    ? 'challenged'
    : needsEvidence
      ? 'needs-evidence'
      : 'pass'

  const checks = {
    anchorOk,
    rationaleOk: !hollowReason,
    conflictOk: !earlierConflict && unaddressedRevoked.length === 0,
    hasEvidence,
    coveringCases: covering.length,
    probeOk,
  }
  const score = Math.max(
    0,
    100 - (!anchorOk ? 35 : 0) - (hollowReason ? 30 : 0) - (hasFatalChallenge && anchorOk && !hollowReason ? 25 : 0) - (needsEvidence ? 30 : 0),
  )

  return recordAdversarialVerdict(root, entry, {
    verdict,
    challenges,
    checks,
    reviewer: 'deterministic',
    score,
  })
}

/**
 * Build an isolated fresh-context falsification packet for an external/subagent reviewer.
 */
export function buildAdversarialReviewPacket(root, entryId) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const entry = primary.find((e) => e.id === entryId)
  if (!entry) {
    return { ok: false, message: `未找到条目：${entryId}` }
  }
  const paths = anchorPathsOf(entry.anchor)
  const conflictingEntries = primary
    .filter((e) => e.id !== entry.id && (
      anchorPathsOf(e.anchor).some((p) => paths.some((np) => samePath(p, np)))
    ))
    .slice(-5)
    .map((e) => ({ id: e.id, status: e.status, title: e.title, why: e.why, tradeoff: e.tradeoff }))

  const anchorSnippet = readAnchorSnippet(root, entry.anchor)
  const gitDiffSnippet = readGitDiffSnippet(root, entry)
  const risk = classifyReviewRisk(root, entry, { primaryEntries: primary })

  return {
    ok: true,
    entryId: entry.id,
    risk,
    entry: {
      id: entry.id,
      title: entry.title,
      type: entry.type,
      status: entry.status,
      anchor: entry.anchor,
      background: entry.background,
      change: entry.change,
      why: entry.why,
      tradeoff: entry.tradeoff,
      signals: entry.signals,
      verify: entry.verify,
      probe: entry.probe,
    },
    anchorSnippet,
    gitDiffSnippet,
    conflictingEntries,
    falsificationPrompt: [
      `你是一个全新上下文的独立对抗审查员，禁止沿用原会话假设，只允许只读核查。请尝试证伪台账条目 ${entry.id}：`,
      `1. 核对改动（change）与源码片段/Git Diff 是否真正对应，锚点符号是否存活；`,
      `2. 检查原因（why）是否只是停在表面现象或与标题同义重复，是否有被忽略的替代假设或历史矛盾；`,
      `3. 若存在反例、因果不充分或缺少可复现验证，输出 verdict="challenged" 或 "needs-evidence" 并列出 challenges；仅当证据链闭合时输出 verdict="pass"；`,
      `4. 严格输出单个 JSON 对象（不要额外解释）：{"verdict":"pass|challenged|needs-evidence","score":0-100,"challenges":["..."],"summary":"..."}`,
    ].join('\n'),
  }
}

export function buildSubagentFalsificationPrompt(packet) {
  return [
    packet.falsificationPrompt,
    '',
    '--- 待审查条目 ---',
    JSON.stringify(packet.entry, null, 2),
    packet.anchorSnippet ? `\n--- 锚点源码片段 ---\n${packet.anchorSnippet}` : '',
    packet.gitDiffSnippet ? `\n--- Git Diff 片段 ---\n${packet.gitDiffSnippet}` : '',
    packet.conflictingEntries?.length > 0
      ? `\n--- 同路径历史条目 ---\n${JSON.stringify(packet.conflictingEntries, null, 2)}`
      : '',
  ].filter(Boolean).join('\n')
}

export function parseSubagentReviewOutput(raw) {
  const tryExtractObj = (val) => {
    if (!val) return null
    if (typeof val === 'object' && !Array.isArray(val)) {
      if (typeof val.verdict === 'string') return val
      if (val.structured_output && typeof val.structured_output === 'object') return tryExtractObj(val.structured_output)
      if (typeof val.result === 'string') return tryExtractObj(val.result)
      if (typeof val.text === 'string') return tryExtractObj(val.text)
      if (typeof val.output === 'string') return tryExtractObj(val.output)
      return null
    }
    const text = String(val).trim()
    if (!text) return null
    // Direct JSON parse
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') return tryExtractObj(parsed)
    } catch { /* fall through */ }
    // Markdown ```json ... ``` block or first {...} object containing "verdict"
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
    if (fence) {
      try {
        const parsed = JSON.parse(fence[1].trim())
        const extracted = tryExtractObj(parsed)
        if (extracted) return extracted
      } catch { /* fall through */ }
    }
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1))
        const extracted = tryExtractObj(parsed)
        if (extracted) return extracted
      } catch { /* fall through */ }
    }
    return null
  }

  const obj = tryExtractObj(raw)
  if (!obj || typeof obj.verdict !== 'string') {
    return { ok: false, error: 'invalid-subagent-output', rawSnippet: String(typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')).slice(0, 240) }
  }
  const rawVerdict = obj.verdict.trim().toLowerCase()
  const verdict = ['pass', 'challenged', 'needs-evidence', 'reject', 'fail'].includes(rawVerdict)
    ? ((rawVerdict === 'reject' || rawVerdict === 'fail') ? 'challenged' : rawVerdict)
    : ''
  if (!verdict) {
    return { ok: false, error: `unknown-verdict:${rawVerdict}`, rawSnippet: String(obj.verdict) }
  }
  const challenges = Array.isArray(obj.challenges)
    ? obj.challenges.map((c) => String(c ?? '').trim()).filter(Boolean)
    : (typeof obj.summary === 'string' && obj.summary.trim() && verdict !== 'pass' ? [obj.summary.trim()] : [])
  const score = Number.isFinite(Number(obj.score))
    ? Math.max(0, Math.min(100, Math.round(Number(obj.score))))
    : (verdict === 'pass' ? 95 : verdict === 'needs-evidence' ? 60 : 25)
  return {
    ok: true,
    verdict,
    challenges,
    score,
    summary: typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 240) : '',
  }
}

function findBinaryOnPath(binName) {
  const pathEnv = process.env.PATH || process.env.Path || ''
  if (!pathEnv) return ''
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of pathEnv.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    for (const ext of exts) {
      const candidate = join(cleanDir, `${binName}${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return ''
}

export function detectAvailableSubagentRunner(preferred = 'auto', customCommand = '') {
  const pref = String(preferred || 'auto').trim().toLowerCase()
  if (pref === 'none' || pref === 'off' || pref === 'disabled') {
    return { available: false, runner: 'none', reason: 'disabled' }
  }
  if ((pref === 'command' || pref === 'auto') && customCommand && String(customCommand).trim()) {
    return { available: true, runner: 'command', command: String(customCommand).trim() }
  }
  if (pref === 'claude' || pref === 'auto') {
    const bin = findBinaryOnPath('claude')
    if (bin) return { available: true, runner: 'claude', bin }
    if (pref === 'claude') return { available: false, runner: 'none', reason: 'claude-cli-not-found' }
  }
  if (pref === 'codex' || pref === 'auto') {
    const bin = findBinaryOnPath('codex')
    if (bin) return { available: true, runner: 'codex', bin }
    if (pref === 'codex') return { available: false, runner: 'none', reason: 'codex-cli-not-found' }
  }
  return { available: false, runner: 'none', reason: 'no-cli-runner-found' }
}

function splitCommandLine(cmd) {
  const tokens = []
  let cur = ''
  let quote = ''
  for (const ch of String(cmd || '').trim()) {
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur) tokens.push(cur)
  return tokens
}

/**
 * Dispatch an isolated read-only subagent review for a single entry.
 * Supports:
 *   1. Injectable `options.subagentRunner` / `exec.subagentRunner` / `ctx.get('memledgerReviewRunner')`
 *   2. CLI headless read-only subagent (`claude -p --permission-mode plan`, `codex exec --sandbox read-only`, or custom `command`)
 *   3. Graceful fallback returning ready-to-delegate `{ packet, subagentPrompt }` for DSH `subagent` tool
 */
export async function dispatchSubagentReview(root, entryId, options = {}) {
  const packet = buildAdversarialReviewPacket(root, entryId)
  if (!packet.ok) return packet

  const prompt = buildSubagentFalsificationPrompt(packet)
  const effCfg = effectiveConfigFor(root)
  const runnerFn = typeof options.subagentRunner === 'function'
    ? options.subagentRunner
    : (typeof options.exec?.subagentRunner === 'function'
      ? options.exec.subagentRunner
      : (typeof options.ctx?.get === 'function'
        ? (() => { try { return options.ctx.get('memledgerReviewRunner', false) } catch { return null } })()
        : null))

  let rawResult = null
  let usedRunner = ''

  if (typeof runnerFn === 'function') {
    usedRunner = typeof options.runnerName === 'string' && options.runnerName ? options.runnerName : 'injected'
    rawResult = await runnerFn(packet, { root, entryId, prompt, readonly: true })
  } else {
    const runnerPref = typeof options.runner === 'string' && options.runner ? options.runner : effCfg.reviewRunner
    const customCmd = typeof options.command === 'string' && options.command ? options.command : effCfg.reviewCommand
    const detected = detectAvailableSubagentRunner(runnerPref, customCmd)
    if (!detected.available) {
      return {
        ok: false,
        dispatched: false,
        fallbackToPacket: true,
        reason: detected.reason,
        entryId,
        packet,
        subagentPrompt: prompt,
        message: `⚖️ 未检测到可用的子代理 Runner（${detected.reason}），已生成 ${entryId} 隔离证伪包供人工或宿主 subagent 委派。`,
      }
    }
    usedRunner = detected.runner
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 45_000
    try {
      if (detected.runner === 'claude') {
        const { stdout } = await execFileAsync(
          detected.bin,
          ['-p', prompt, '--output-format', 'json', '--permission-mode', 'plan', '--allowedTools', 'Read,Grep,Glob', '--no-session-persistence'],
          { cwd: root, encoding: 'utf-8', timeout: timeoutMs, windowsHide: true },
        )
        rawResult = stdout
      } else if (detected.runner === 'codex') {
        const { stdout } = await execFileAsync(
          detected.bin,
          ['exec', '--sandbox', 'read-only', prompt],
          { cwd: root, encoding: 'utf-8', timeout: timeoutMs, windowsHide: true },
        )
        rawResult = stdout
      } else if (detected.runner === 'command') {
        const parts = splitCommandLine(detected.command)
        if (parts.length === 0) {
          return { ok: false, dispatched: false, fallbackToPacket: true, reason: 'empty-custom-command', entryId, packet, subagentPrompt: prompt }
        }
        const { stdout } = await execFileAsync(
          parts[0],
          [...parts.slice(1), '--entry', entryId],
          {
            cwd: root,
            encoding: 'utf-8',
            timeout: timeoutMs,
            windowsHide: true,
            env: { ...process.env, MEMLEDGER_REVIEW_ENTRY: entryId, MEMLEDGER_REVIEW_ROOT: root, MEMLEDGER_REVIEW_PROMPT: prompt },
          },
        )
        rawResult = stdout
      }
    } catch (err) {
      return {
        ok: false,
        dispatched: true,
        runner: usedRunner,
        fallbackToPacket: true,
        reason: `subagent-exec-failed: ${err instanceof Error ? err.message : String(err)}`,
        entryId,
        packet,
        subagentPrompt: prompt,
      }
    }
  }

  const parsed = parseSubagentReviewOutput(rawResult)
  if (!parsed.ok) {
    return {
      ok: false,
      dispatched: true,
      runner: usedRunner,
      fallbackToPacket: true,
      reason: parsed.error,
      rawSnippet: parsed.rawSnippet,
      entryId,
      packet,
      subagentPrompt: prompt,
    }
  }

  const recorded = recordAdversarialVerdict(root, entryId, {
    verdict: parsed.verdict,
    challenges: parsed.challenges,
    score: parsed.score,
    reviewer: `subagent:${usedRunner}`,
    checks: {
      subagent: true,
      readonly: true,
      runner: usedRunner,
      ...(parsed.summary ? { summary: parsed.summary } : {}),
    },
  })
  return {
    ...recorded,
    dispatched: true,
    runner: usedRunner,
    summary: parsed.summary,
    message: `⚖️ 子代理（${usedRunner}）完成 ${entryId} 对抗复核：verdict=${recorded.verdict}（score=${recorded.score}）`,
  }
}

/**
 * Run deterministic adversarial review (and optional isolated read-only subagent
 * review on uncovered high-risk entries) across pending/待验证 or specified entries.
 */
export async function reviewPendingEntries(root, options = {}) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const aliases = readAnchorAliases(root)
  const mvMap = readMachineVerified(root)
  const reviewsMap = readAdversarialReviews(root)

  const selection = selectAdversarialCandidates(root, {
    ...options,
    primaryEntries: primary,
    aliases,
    mvMap,
    reviewsMap,
  })

  const useSubagent = typeof options.subagent === 'boolean' ? options.subagent : selection.policy.subagent
  const maxSubagent = Math.max(1, selection.policy.maxPerRun || 3)

  const results = []
  const pendingReviewPackets = []
  let subagentDispatched = 0
  let subagentSucceeded = 0

  for (const { entry, risk } of selection.candidates) {
    let res = await runDeterministicReview(root, entry, {
      ...options,
      primaryEntries: primary,
      aliases,
      mvMap,
    })

    if (useSubagent && subagentDispatched < maxSubagent && (res.verdict !== 'challenged' || options.forceSubagent === true)) {
      subagentDispatched += 1
      const subRes = await dispatchSubagentReview(root, entry.id, {
        ...options,
        runner: selection.policy.runner,
        command: selection.policy.command,
      })
      if (subRes.ok && subRes.dispatched) {
        subagentSucceeded += 1
        res = subRes
      } else if (subRes.fallbackToPacket && subRes.packet) {
        pendingReviewPackets.push({
          entryId: entry.id,
          risk,
          reason: subRes.reason,
          subagentPrompt: subRes.subagentPrompt,
          packet: subRes.packet,
        })
      }
    }

    results.push({ ...res, risk })
  }

  const passed = results.filter((r) => r.verdict === 'pass').length
  const challenged = results.filter((r) => r.verdict === 'challenged').length
  const needsEvidence = results.filter((r) => r.verdict === 'needs-evidence').length

  const skipNotes = []
  if (selection.skippedCovered.length > 0) skipNotes.push(`跳过已契约覆盖 ${selection.skippedCovered.length} 条`)
  if (selection.skippedLowRisk.length > 0) skipNotes.push(`跳过低风险 ${selection.skippedLowRisk.length} 条`)
  const skipSuffix = skipNotes.length > 0 ? `（${skipNotes.join('，')}）` : ''
  const subSuffix = useSubagent
    ? ` · 子代理复核 ${subagentSucceeded}/${subagentDispatched}` +
      (pendingReviewPackets.length > 0 ? `（待宿主 subagent 委派 ${pendingReviewPackets.length} 条）` : '')
    : ''

  return {
    ok: challenged === 0,
    root,
    policy: selection.policy,
    reviewed: results.length,
    passed,
    challenged,
    needsEvidence,
    skippedCovered: selection.skippedCovered,
    skippedLowRisk: selection.skippedLowRisk,
    subagentDispatched,
    subagentSucceeded,
    pendingReviewPackets,
    results,
    message: results.length === 0
      ? `⚖️ 没有待对抗复核的条目${skipSuffix}。`
      : `⚖️ 对抗复核完成 ${results.length} 条：✅ 通过 ${passed} · ❌ 质疑 ${challenged} · ⚠️ 缺证据 ${needsEvidence}${subSuffix}${skipSuffix}。`,
  }
}
