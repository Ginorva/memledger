// hook-handler.js — Cross-platform PostToolUse hook adapter for Failure-to-Recall.
//
// Adapts Claude Code (`PostToolUse` / `PostToolUseFailure`) and generic agent
// hook JSON payloads into MemLedger's `looksFailed` / `failureText` /
// `rankFailureMatches` / `buildFailureNote` pipeline.
//
// Zero-overhead invariant: non-MemLedger workspaces exit silently with no output
// and no file writes.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isMemLedgerWorkspace } from './inject-rules.js'
import { liveEntries } from './supersede.js'
import { readRoot, readEntries } from './workspace-resolver.js'
import { statsRegistry } from './stats.js'
import { effectiveConfigFor } from './scoring.js'
import { casesCovering } from './suite.js'
import { resolveStorageRoot } from './vault.js'
import { promoteEntriesFromSuccessCommand } from './machine-verify.js'
import { normalizePath } from './anchors.js'
import { checkFocusBoundary } from './module-graph.js'
import {
  looksFailed,
  failureText,
  rankFailureMatches,
  buildFailureNote,
} from './failure-echo.js'

const MAX_HOOK_SIGNATURES = 20

function normalizeToolResult(payload) {
  if (!payload || typeof payload !== 'object') return null
  const resp = payload.tool_response ?? payload.tool_result ?? payload.result ?? null
  const hookEvent = String(payload.hook_event_name ?? payload.event ?? '')

  // String response (e.g. direct error string on PostToolUseFailure)
  if (typeof resp === 'string') {
    const isErr = hookEvent === 'PostToolUseFailure' || payload.is_error === true || payload.isError === true
    return {
      isError: isErr,
      content: [{ type: 'text', text: resp }],
      error: payload.error ? { message: String(payload.error) } : undefined,
    }
  }

  const obj = resp && typeof resp === 'object' ? resp : {}
  const exitCode = typeof obj.exitCode === 'number'
    ? obj.exitCode
    : typeof obj.exit_code === 'number'
      ? obj.exit_code
      : typeof payload.exit_code === 'number'
        ? payload.exit_code
        : undefined

  const isError = exitCode === 0
    ? false
    : Boolean(
        obj.isError === true ||
        obj.is_error === true ||
        payload.isError === true ||
        payload.is_error === true ||
        hookEvent === 'PostToolUseFailure' ||
        obj.interrupted === true,
      )

  const errMsg = typeof payload.error === 'string'
    ? payload.error
    : typeof payload.error?.message === 'string'
      ? payload.error.message
      : typeof obj.error === 'string'
        ? obj.error
        : typeof obj.error?.message === 'string'
          ? obj.error.message
          : undefined

  const content = Array.isArray(obj.content)
    ? obj.content
    : typeof obj.text === 'string'
      ? [{ type: 'text', text: obj.text }]
      : []

  return {
    isError,
    error: errMsg ? { message: errMsg } : undefined,
    value: {
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(obj.timedOut === true ? { timedOut: true } : {}),
      ...(obj.sandbox ? { sandbox: obj.sandbox } : {}),
      ...(obj.stderr !== undefined ? { stderr: obj.stderr } : {}),
      ...(obj.stdout !== undefined ? { stdout: obj.stdout } : {}),
    },
    content,
  }
}

function defaultDedupCachePath(root) {
  return join(resolveStorageRoot(root), 'docs', '.memledger-hook-cache.json')
}

function rememberSignatureAcrossRuns(cachePath, sessionId, signature) {
  try {
    let data = { sessions: {} }
    if (existsSync(cachePath)) {
      const raw = JSON.parse(readFileSync(cachePath, 'utf-8'))
      if (raw && typeof raw === 'object' && typeof raw.sessions === 'object') {
        data = raw
      }
    }
    const key = sessionId || 'default'
    const list = Array.isArray(data.sessions[key]) ? data.sessions[key] : []
    if (list.includes(signature)) return false

    const nextList = [...list, signature].slice(-MAX_HOOK_SIGNATURES)
    // Keep at most 10 recent sessions in cache
    const nextSessions = { ...data.sessions, [key]: nextList }
    const keys = Object.keys(nextSessions)
    if (keys.length > 10) {
      for (const oldKey of keys.slice(0, keys.length - 10)) {
        delete nextSessions[oldKey]
      }
    }
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({ sessions: nextSessions }, null, 2), 'utf-8')
    return true
  } catch {
    return true
  }
}

/**
 * Evaluate a PostToolUse hook payload and return optional Claude Code JSON output.
 */
export function handleHookPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object') {
    return { matched: false, pushed: false, output: null }
  }
  const toolName = String(payload.tool_name ?? payload.toolName ?? payload.name ?? '')
  if (!toolName || toolName.startsWith('ledger_') || toolName.startsWith('mcp__memledger__')) {
    return { matched: false, pushed: false, output: null, reason: 'self-tool' }
  }

  const rawCwd = typeof options.root === 'string' && options.root
    ? options.root
    : typeof payload.cwd === 'string' && payload.cwd
      ? payload.cwd
      : typeof payload.workspace_root === 'string' && payload.workspace_root
        ? payload.workspace_root
        : process.cwd()

  const root = readRoot({ root: options.root || undefined }, { workspaceRoot: resolve(rawCwd) })
  if (!isMemLedgerWorkspace(root)) {
    return { matched: false, pushed: false, output: null, reason: 'non-ledger-workspace' }
  }

  const normalized = normalizeToolResult(payload)
  const toolInput = payload.tool_input ?? payload.args ?? {}
  const writtenPath = String(toolInput?.file_path ?? toolInput?.path ?? '')
  const stats = statsRegistry.get(root)
  const deliveryMode = options.deliveryMode === 'shadow'
    ? 'shadow'
    : options.deliveryMode === 'full'
      ? 'full'
      : effectiveConfigFor(root).deliveryMode

  if (!looksFailed(normalized)) {
    stats.observeToolOutcome({ isError: false, toolName, writtenPath, deliveryMode })
    const cmdText = String(toolInput?.command ?? toolInput?.cmd ?? '').trim()
    let promoted = []
    if (cmdText) {
      try {
        const loadEntries = options.readEntries ?? readEntries
        const entries = liveEntries(loadEntries(root))
        promoted = promoteEntriesFromSuccessCommand(root, { command: cmdText, entries })
      } catch {
        promoted = []
      }
    }

    if (writtenPath && /edit|write|patch|replace|create/i.test(toolName)) {
      const notes = []
      let reason = ''
      try {
        const normWritten = normalizePath(writtenPath)
        const hits = casesCovering(root, [normWritten])
        if (hits.length > 0) {
          const sessionId = String(payload.session_id ?? payload.sessionId ?? 'default')
          const cachePath = options.cachePath ?? defaultDedupCachePath(root)
          const guardSig = `contract-guard::${normWritten}`
          if (rememberSignatureAcrossRuns(cachePath, sessionId, guardSig)) {
            const caseList = hits.slice(0, 4).map((h) => `${h.program}:${h.case.id}`).join('、')
            const more = hits.length > 4 ? ` 等 ${hits.length} 例` : ''
            notes.push(`🧪 契约提醒：已修改 \`${normWritten}\`，关联契约 [${caseList}${more}] 待复验（可运行 \`npx dsh-memledger suite-run --paths ${normWritten}\` 或 \`ledger_suite action=run\`）。`)
            reason = 'contract-guard'
          }
        }
      } catch {
        // best-effort contract guard
      }
      try {
        const focusRes = checkFocusBoundary(root, writtenPath)
        if (focusRes.active && !focusRes.inScope && focusRes.note) {
          const sessionId = String(payload.session_id ?? payload.sessionId ?? 'default')
          const cachePath = options.cachePath ?? defaultDedupCachePath(root)
          const fenceSig = `focus-fence::${focusRes.scope}::${focusRes.file}`
          if (rememberSignatureAcrossRuns(cachePath, sessionId, fenceSig)) {
            notes.push(focusRes.note)
            if (!reason) reason = 'focus-fence'
          }
        }
      } catch {
        // best-effort soft focus guard
      }
      if (notes.length > 0) {
        const note = notes.join('\n')
        if (options.flush !== false) stats.flush()
        const hookEvent = String(payload.hook_event_name ?? 'PostToolUse')
        return {
          matched: true,
          pushed: true,
          reason,
          note,
          ...(promoted.length > 0 ? { promoted } : {}),
          output: {
            hookSpecificOutput: {
              hookEventName: hookEvent === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse',
              additionalContext: note,
            },
          },
        }
      }
    }

    if (options.flush !== false) stats.flush()
    return {
      matched: false,
      pushed: false,
      output: null,
      reason: 'not-failed',
      ...(promoted.length > 0 ? { promoted } : {}),
    }
  }

  const text = failureText(normalized)
  if (text.length < 8) {
    return { matched: false, pushed: false, output: null, reason: 'short-text' }
  }

  const sig = `${toolName}::${text.slice(0, 160)}`
  stats.observeToolOutcome({ isError: true, sig, toolName, writtenPath, deliveryMode })

  const loadEntries = options.readEntries ?? readEntries
  const entries = liveEntries(loadEntries(root))
  const top = rankFailureMatches(entries, text, 5)

  if (top.length === 0) {
    stats.recordFailureEcho(false, false)
    if (options.flush !== false) stats.flush()
    return { matched: false, pushed: false, output: null, reason: 'no-signal-match' }
  }

  if (deliveryMode === 'shadow') {
    stats.recordSearchHits(top.length, { deliveryMode: 'shadow' })
    if (options.flush !== false) stats.flush()
    return { matched: true, pushed: false, output: null, reason: 'shadow-arm' }
  }

  const sessionId = String(payload.session_id ?? payload.sessionId ?? 'default')
  const cachePath = options.cachePath ?? defaultDedupCachePath(root)
  if (!rememberSignatureAcrossRuns(cachePath, sessionId, sig)) {
    stats.recordFailureEcho(true, false)
    if (options.flush !== false) stats.flush()
    return { matched: true, pushed: false, output: null, reason: 'deduplicated' }
  }

  const note = buildFailureNote(top[0].entry)
  stats.recordFailureEcho(true, true, { entryId: top[0].entry.id, sig, toolName })
  if (options.flush !== false) stats.flush()

  const hookEvent = String(payload.hook_event_name ?? 'PostToolUse')
  const output = {
    hookSpecificOutput: {
      hookEventName: hookEvent === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse',
      additionalContext: note,
    },
  }

  return {
    matched: true,
    pushed: true,
    entryId: top[0].entry.id,
    note,
    output,
  }
}
