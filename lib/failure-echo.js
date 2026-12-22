// failure-echo.js — "Failure-to-Recall" hook via DSH `tools/post-execute` waterfall.
//
// PRECEPT (arXiv 2611.33519) showed that passive logging alone fails to prevent
// repeated mistakes across sessions (26.7% vs 27.5% baseline) unless knowledge is
// activated at the exact failure point.
//
// Subscribes to `ctx.on('tools/post-execute', async (exec, result, next) => ...)`
// and appends matching confirmed ledger entries into `decision.content`.
// Strictly isolated from ML 8-dim features (lib/ml-model.js FEATURE_COUNT=8).

import { CONFIRMED_STATUSES } from './schema.js'
import { liveEntries } from './supersede.js'
import { statsRegistry } from './stats.js'
import { readRoot, readEntries } from './workspace-resolver.js'
import { isMemLedgerWorkspace } from './inject-rules.js'
import { cutHead } from './text-util.js'
import { recordIncident } from './incidents.js'
import { effectiveConfigFor } from './scoring.js'
import { escapeTemplateGroups } from './template-guard.js'
import { redactSecrets } from './redact.js'

const MAX_FAILURE_TEXT = 4000
const MAX_DEDUP_SIZE = 20

/**
 * Determine whether a tool execution result represents a failure.
 * Mirrors DSH's tool result contract: explicit `value.exitCode === 0` means the
 * command succeeded and never falls back to text regex matching.
 */
export function looksFailed(result) {
  if (!result || typeof result !== 'object') return false
  if (result.isError === true) return true
  const val = result.value
  if (val && typeof val === 'object') {
    if (typeof val.exitCode === 'number') {
      if (val.exitCode === 0) return false
      return true
    }
    if (val.timedOut === true) return true
    if (val.sandbox?.denied === true) return true
  }
  const blocks = Array.isArray(result.content) ? result.content : []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') {
      if (/\[exit code:\s*[1-9]\d*\]/i.test(b.text)) return true
    }
  }
  return false
}

/**
 * Extract structured-first failure text (up to 4000 chars).
 */
export function failureText(result) {
  if (!result || typeof result !== 'object') return ''
  const parts = []
  if (typeof result.error?.message === 'string' && result.error.message.trim()) {
    parts.push(result.error.message.trim())
  }
  const info = result.error?.info
  if (info && typeof info === 'object') {
    const bits = [info.name, info.code, info.reason].filter((x) => typeof x === 'string' && x.trim())
    if (bits.length > 0) parts.push(bits.join(' '))
  }
  const stderr = typeof result.value?.stderr?.text === 'string'
    ? result.value.stderr.text
    : typeof result.value?.stderr === 'string'
      ? result.value.stderr
      : ''
  if (stderr.trim()) parts.push(stderr.trim())
  const stdout = typeof result.value?.stdout?.text === 'string'
    ? result.value.stdout.text
    : typeof result.value?.stdout === 'string'
      ? result.value.stdout
      : ''
  if (stdout.trim()) parts.push(stdout.trim())
  const blocks = Array.isArray(result.content) ? result.content : []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      parts.push(b.text.trim())
    }
  }
  return parts.join('\n').trim().slice(0, MAX_FAILURE_TEXT)
}

/**
 * Strip drive letters and user-home directory prefixes before matching so shared
 * directory names (e.g. `D:\work\`, `/Users/alice/`) never falsely match.
 */
export function stripPathNoise(text) {
  return String(text ?? '')
    .replace(/[A-Za-z]:\\(?:[^\\\s:"']+[\\/])+/g, '')
    .replace(/\/(?:Users|home)\/[^/\s]+\/(?:[^/\s]+\/)*/g, '')
}

function tokenizeCompound(text) {
  const cleaned = stripPathNoise(text).toLowerCase()
  const raw = cleaned.match(/[a-z0-9_./:-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? []
  return new Set(raw)
}

/**
 * Score a candidate ledger entry against failure text.
 * Entries with empty `signals` do not participate (prevents false-positive spam).
 * Keeps compound tokens intact (counted once, not split on `-`/`/`).
 */
export function scoreFailureMatch(entry, rawText) {
  const signals = Array.isArray(entry?.signals)
    ? entry.signals.map((s) => redactSecrets(String(s).trim())).filter(Boolean)
    : []
  if (signals.length === 0) return { score: 0, signalHits: 0, keywordHits: 0 }

  const redactedText = redactSecrets(String(rawText ?? ''))
  const normalizedText = stripPathNoise(redactedText).toLowerCase()
  let signalHits = 0
  for (const sig of signals) {
    const s = stripPathNoise(sig).toLowerCase()
    if (s.length >= 2 && normalizedText.includes(s)) {
      signalHits += 1
    }
  }
  if (signalHits === 0) return { score: 0, signalHits: 0, keywordHits: 0 }

  const signalScore = Math.min(15, signalHits * 5)
  const textTokens = tokenizeCompound(redactedText)

  let titleHits = 0
  for (const tok of tokenizeCompound(entry.title ?? '')) {
    if (textTokens.has(tok)) titleHits += 1
  }
  const titleScore = Math.min(8, titleHits * 2)

  let bodyHits = 0
  const bodySource = `${entry.why ?? ''} ${entry.change ?? ''} ${(entry.keywords ?? []).join(' ')}`
  for (const tok of tokenizeCompound(bodySource)) {
    if (textTokens.has(tok)) bodyHits += 1
  }
  const bodyScore = Math.min(4, bodyHits * 1)
  const confirmedBoost = CONFIRMED_STATUSES.has(entry.status) ? 2 : 0

  return {
    score: signalScore + titleScore + bodyScore + confirmedBoost,
    signalHits,
    keywordHits: titleHits + bodyHits,
  }
}

/**
 * Rank candidate entries using RRF (k=5) combining signal-match rank and keyword-overlap rank.
 */
export function rankFailureMatches(entries, rawText, limit = 5) {
  const scored = []
  for (const entry of entries) {
    if (!CONFIRMED_STATUSES.has(entry.status)) continue
    const m = scoreFailureMatch(entry, rawText)
    if (m.score > 0) scored.push({ entry, ...m })
  }
  if (scored.length === 0) return []

  const bySignal = [...scored].sort((a, b) => b.signalHits - a.signalHits || b.score - a.score)
  const byKeyword = [...scored].sort((a, b) => b.keywordHits - a.keywordHits || b.score - a.score)
  const rrfK = 5
  const rrfMap = new Map()
  bySignal.forEach((item, idx) => {
    rrfMap.set(item.entry.id, (rrfMap.get(item.entry.id) ?? 0) + 1 / (rrfK + idx + 1))
  })
  byKeyword.forEach((item, idx) => {
    rrfMap.set(item.entry.id, (rrfMap.get(item.entry.id) ?? 0) + 1 / (rrfK + idx + 1))
  })

  scored.sort((a, b) => {
    const ra = rrfMap.get(a.entry.id) ?? 0
    const rb = rrfMap.get(b.entry.id) ?? 0
    if (Math.abs(rb - ra) > 1e-9) return rb - ra
    return b.score - a.score
  })
  return scored.slice(0, limit)
}

export function buildFailureNote(entry) {
  const rawWhy = redactSecrets(String(entry.why || entry.change || '')).replace(/\s+/g, ' ').trim()
  const snippet = cutHead(rawWhy, 198, '…', 200)
  const safeTitle = escapeTemplateGroups(redactSecrets(String(entry.title ?? '')))
  const safeSnippet = escapeTemplateGroups(snippet)
  return [
    `[memledger] 命中历史记录：${safeTitle}`,
    `处理：${safeSnippet}`,
    `(条目 ${entry.id}；用 ledger_search 看完整条目，用 ledger_add 写「结案 ${entry.id}」更正)`,
  ].join('\n')
}

/**
 * Register the `tools/post-execute` failure-recall listener.
 * Never throws into apply(); gracefully no-ops when `ctx.on` is absent.
 */
export function registerFailureEcho(ctx, log = () => {}, deps = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    log('ctx.on not available; failure-echo skipped')
    return () => {}
  }

  const resolveRoot = deps.readRoot ?? readRoot
  const loadEntries = deps.readEntries ?? readEntries
  const recentSignatures = new Set()

  const rememberSig = (sig) => {
    if (recentSignatures.has(sig)) return false
    recentSignatures.add(sig)
    if (recentSignatures.size > MAX_DEDUP_SIZE) {
      const oldest = recentSignatures.values().next().value
      if (oldest !== undefined) recentSignatures.delete(oldest)
    }
    return true
  }

  let off
  try {
    off = ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = typeof next === 'function' ? await next() : { kind: 'accept' }
      try {
        if (!decision || decision.kind !== 'accept') return decision
        if (exec?.signal?.aborted === true) return decision
        const toolName = String(exec?.name ?? '')
        if (toolName.startsWith('ledger_')) return decision

        const writtenPath = String(exec?.args?.file_path ?? exec?.args?.path ?? '')
        const root = resolveRoot({}, exec)
        const deliveryMode = exec?.deliveryMode === 'shadow'
          ? 'shadow'
          : exec?.deliveryMode === 'full'
            ? 'full'
            : (isMemLedgerWorkspace(root) ? effectiveConfigFor(root).deliveryMode : 'full')
        const failed = looksFailed(result)
        if (!failed) {
          if (isMemLedgerWorkspace(root)) {
            statsRegistry.get(root).observeToolOutcome({ isError: false, toolName, writtenPath, deliveryMode })
          }
          return decision
        }

        const text = failureText(result)
        if (text.length < 8) return decision

        const stats = statsRegistry.get(root)
        const sig = `${toolName}::${text.slice(0, 160)}`
        stats.observeToolOutcome({ isError: true, sig, toolName, writtenPath, deliveryMode })

        const entries = liveEntries(loadEntries(root))
        const top = rankFailureMatches(entries, text, 5)
        if (top.length === 0) {
          stats.recordFailureEcho(false, false)
          return decision
        }

        if (deliveryMode === 'shadow') {
          stats.recordSearchHits(top.length, { deliveryMode: 'shadow' })
          return decision
        }

        const best = top[0].entry
        if (!rememberSig(sig)) {
          stats.recordFailureEcho(true, false)
          return decision
        }

        const note = buildFailureNote(best)
        stats.recordFailureEcho(true, true, { entryId: best.id, sig, toolName })
        recordIncident(root, {
          kind: 'failure-recall',
          entryId: best.id,
          anchor: best.anchor || '',
          detail: best.title || '',
          evidence: toolName || '',
        })

        if (decision.value !== undefined && decision.content === undefined) {
          return {
            ...decision,
            additionalContexts: [
              ...(Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []),
              { role: 'user', content: [{ type: 'text', text: note }] },
            ],
          }
        }
        const baseContent = Array.isArray(decision.content)
          ? decision.content
          : Array.isArray(result?.content)
            ? result.content
            : []
        return {
          ...decision,
          kind: 'accept',
          content: [...baseContent, { type: 'text', text: note }],
        }
      } catch {
        return decision
      }
    })
  } catch (cause) {
    log('failure-echo failed to subscribe: ' + (cause instanceof Error ? cause.message : String(cause)))
    return () => {}
  }

  return typeof off === 'function' ? off : () => {}
}
