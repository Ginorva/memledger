// approval.js — Human approval gate & cryptographic content binding (approvedSha256).
//
// Prevents TOCTOU tampering (Loom v1.4.1 `approved_sha256` / dsh-memory-domains):
//   - Agent/MCP writes default to `approval: 'pending'`
//   - Human operator approval via CLI (`--approve <id>`) binds `approvedSha256`
//     to the canonical entry digest
//   - Any subsequent edit to the entry's content invalidates the hash (`stale`)
//   - Rejected or archived entries retain all audit fields and are never deleted.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { withLedgerLock, LedgerManager } from './ledger-manager.js'
import { parseLedgerMarkdown, formatEntryBlock, ENTRY_BEGIN, ENTRY_END } from './markdown-parser.js'
import { ledgerPathOf } from './workspace-resolver.js'
import { canonicalEntryPayload, canonicalEntryHash } from './entry-hash.js'
import { REVOKED_STATUSES, evidenceGradeOf } from './schema.js'
import { resolveStorageRoot } from './vault.js'
import { appendApprovalEvent } from './approval-log.js'

export { canonicalEntryPayload, canonicalEntryHash }

function cleanStr(val) {
  return String(val ?? '').trim()
}

/**
 * Normalize evidence references by trimming and deduplicating (StrataGate 0.3.91).
 */
export function normalizeEvidenceRefs(refs = []) {
  if (!Array.isArray(refs)) return []
  return [...new Set(refs.map((r) => String(r ?? '').trim()).filter(Boolean))].slice(0, 24)
}

/**
 * Evaluate the approval state of an entry.
 * Returns `{ state: 'approved'|'pending'|'rejected'|'stale', reason, inferred, hash? }`.
 */
export function evaluateApproval(entry, ctx = {}) {
  if (!entry || typeof entry !== 'object') {
    return { state: 'pending', reason: '条目为空，视为待审', inferred: true }
  }
  if (entry.approval === 'rejected') {
    return { state: 'rejected', reason: '该条目已被人工拒绝（approval=rejected）', inferred: false }
  }
  const normalizedForHash = Array.isArray(entry.signals)
    ? { ...entry, signals: entry.signals.map((s) => String(s ?? '').trim()).filter(Boolean) }
    : entry
  const grade = evidenceGradeOf(entry, ctx)
  const sha = cleanStr(entry.approvedSha256)
  if (sha.length > 0) {
    const actual = canonicalEntryHash(normalizedForHash)
    if (actual.toLowerCase() === sha.toLowerCase()) {
      return {
        state: 'approved',
        reason: `内容哈希与人工批准版本一致（证据级 ${grade}）`,
        evidenceGrade: grade,
        inferred: false,
        hash: actual,
      }
    }
    return {
      state: 'stale',
      reason: REVOKED_STATUSES.has(entry.status)
        ? `人工批准的内容已被改动且条目处于撤回态（${entry.status}），需重新确认`
        : '人工批准的内容已被改动，需重新确认',
      ...(REVOKED_STATUSES.has(entry.status) ? { revoked: true } : {}),
      evidenceGrade: grade,
      inferred: false,
      expected: sha,
      actual,
    }
  }
  if (entry.approval === 'approved') {
    return { state: 'approved', reason: '已人工批准', inferred: false }
  }
  const mv = ctx?.machineVerified
  if (mv && typeof mv === 'object' && typeof mv.sha256 === 'string' && mv.sha256.length > 0) {
    const actual = canonicalEntryHash(normalizedForHash)
    if (actual.toLowerCase() === mv.sha256.toLowerCase()) {
      const mvEval = { state: 'machine-verified', verifiedBy: mv.verifiedBy || 'probe' }
      const mvGrade = evidenceGradeOf(entry, { ...ctx, approvalEval: mvEval })
      return {
        state: 'machine-verified',
        reason: `已通过机器自动验签（${mv.verifiedBy || 'probe'}，证据级 ${mvGrade}）`,
        verifiedBy: mv.verifiedBy || 'probe',
        verifiedAt: mv.verifiedAt || '',
        evidence: mv.evidence || '',
        promotedStatus: mv.promotedStatus || '',
        evidenceGrade: mvGrade,
        inferred: false,
        hash: actual,
      }
    }
    return {
      state: 'stale',
      reason: '机器验签后的条目内容已被改动，需重新核验',
      evidenceGrade: grade,
      inferred: false,
      expected: mv.sha256,
      actual,
    }
  }
  if (entry.approval === 'pending') {
    return { state: 'pending', reason: '该条目未经人工批准（approval=pending）', inferred: false }
  }
  // Backward compatibility for legacy entries created before v0.3.2 approval gate:
  // explicit operator entries with authoredBy are inferred approved; others default pending.
  if (entry.authority === 'operator' && cleanStr(entry.authoredBy).length > 0) {
    return { state: 'approved', reason: '存量 operator 条目推断为已批准', inferred: true }
  }
  return { state: 'pending', reason: '该条目未经人工批准（approval=pending）', inferred: true }
}

function replaceEntryBlockInMarkdown(content, entryId, nextEntry) {
  const lines = content.split('\n')
  const headingRe = /^###\s+(CL-\d{8}-\d+)\s+·\s+(.+?)\s*$/
  let startIdx = -1
  let endIdx = lines.length
  for (let i = 0; i < lines.length; i += 1) {
    const m = headingRe.exec(lines[i])
    if (!m) continue
    if (m[1] === entryId) {
      startIdx = i
    } else if (startIdx !== -1) {
      endIdx = i
      break
    }
  }
  if (startIdx === -1) return null
  if (endIdx === lines.length) {
    const markerIdx = lines.findIndex((l, idx) => idx > startIdx && l.trim() === ENTRY_END)
    if (markerIdx !== -1) endIdx = markerIdx
  }
  const rendered = formatEntryBlock(nextEntry).trimEnd()
  const before = lines.slice(0, startIdx).join('\n').replace(/\n+$/, '')
  const after = lines.slice(endIdx).join('\n').replace(/^\n+/, '')
  const middle = before ? `${before}\n\n${rendered}` : rendered
  return after ? `${middle}\n\n${after}` : `${middle}\n`
}

/**
 * Approve or reject an entry in-place in the primary ledger (or archive file),
 * recording `approvedBy`, `approvedAt`, `approvedSha256` without modifying any
 * content fields (`why`, `anchor`, `authority`, `authoredBy`, `signals`).
 */
export function setEntryApproval(root, entryId, action, options = {}) {
  const id = cleanStr(entryId)
  if (!/^CL-\d{8}-\d+$/.test(id)) {
    return { ok: false, root, message: `条目 ID 格式错误：${entryId}` }
  }
  if (action !== 'approve' && action !== 'reject') {
    return { ok: false, root, message: `不支持的审批动作：${action}` }
  }
  const channel = cleanStr(options.channel || 'cli')
  if (channel === 'agent' || channel === 'mcp') {
    return {
      ok: false,
      refused: true,
      verdict: 'approval-denied',
      root,
      message: '拒绝审批：agent/MCP 通道不得执行人工批准或拒绝操作，请通过本地 CLI 执行。',
    }
  }

  return withLedgerLock(root, () => {
    const candidates = []
    const primaryPath = ledgerPathOf(root)
    if (existsSync(primaryPath)) candidates.push({ path: primaryPath, isPrimary: true })
    const archivesDir = join(resolveStorageRoot(root), 'docs', 'archives')
    if (existsSync(archivesDir)) {
      for (const f of readdirSync(archivesDir)) {
        if (f.endsWith('.md')) candidates.push({ path: join(archivesDir, f), isPrimary: false })
      }
    }

    for (const file of candidates) {
      const raw = readFileSync(file.path, 'utf-8')
      const entries = parseLedgerMarkdown(raw)
      const target = entries.find((e) => e.id === id)
      if (!target) continue

      const approvedBy = cleanStr(options.approvedBy) || 'operator:cli'
      const approvedAt = cleanStr(options.approvedAt) || new Date().toISOString()
      const approvedSha256 = action === 'approve' ? canonicalEntryHash(target) : ''
      const updated = {
        ...target,
        approval: action === 'approve' ? 'approved' : 'rejected',
        approvedBy,
        approvedAt,
        approvedSha256,
      }
      const nextRaw = replaceEntryBlockInMarkdown(raw, id, updated)
      if (!nextRaw) {
        return { ok: false, root, message: `无法定位条目 ${id} 的 Markdown 区块。` }
      }
      writeFileAtomic(file.path, nextRaw, { backup: true })
      appendApprovalEvent(root, {
        entryId: id,
        action: updated.approval,
        actor: approvedBy,
        actorKind: 'person',
        sha256: approvedSha256,
        reason: cleanStr(options.reason),
        ts: approvedAt,
      })
      if (file.isPrimary) {
        const manager = new LedgerManager(root)
        manager._reindexUnlocked()
      }
      return {
        ok: true,
        root,
        entryId: id,
        approval: updated.approval,
        approvedBy,
        approvedAt,
        approvedSha256,
        message:
          action === 'approve'
            ? `已人工批准 ${id}（approvedBy=${approvedBy}, sha256=${approvedSha256.slice(0, 12)}…）`
            : `已标记拒绝 ${id}（approval=rejected，审计记录已保留）`,
      }
    }

    return { ok: false, root, message: `未找到条目 ${id}` }
  })
}
