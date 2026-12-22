// dsh-memledger — ledger_add tool.
//
// Appends a new decision record to the ledger.

import { existsSync } from 'node:fs'
import { LedgerManager } from '../ledger-manager.js'
import { anchorPathsOf, hasLineNumberAnchor, samePath, symbolOf } from '../anchors.js'
import { supersededIdsInText, inheritScope } from '../supersede.js'
import { findConflictingEarlier } from '../fact-claims.js'
import { authorityRank, normalizeScope } from '../schema.js'
import { statsRegistry } from '../stats.js'
import { casesCovering, coverRootPath, isTestPath, latestRun, loadSuite, programOfEntry } from '../suite.js'
import {
  isValidRequirementId,
  linkSubitem,
  requirementPath,
} from '../requirements.js'
import { readRoot, readEntries } from '../workspace-resolver.js'
import { modelRegistry } from '../ml-model.js'
import { writeRecallExport } from '../recall-export.js'
import { localDayOf } from '../time-util.js'
import { currentGitMeta } from '../scanner-git.js'
import { canonicalEntryHash, normalizeEvidenceRefs } from '../approval.js'
import { writeMachineVerified } from '../machine-verify.js'
import { containsSecret, redactEntryFields } from '../redact.js'
import { readWorkspaceSecurityConfig } from '../vault.js'
import { REVOKED_STATUSES } from '../schema.js'

export function addTool() {
  return {
    name: 'ledger_add',
    description:
      '追加决策记录(落地/否决/搁置)；routine跳过。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '仓根。' },
        title: { type: 'string', description: '概括。' },
        type: { type: 'string', enum: ['修复', '新功能', '重构', '口径', '部署', '决策', '埋点', '演练', '文档', '事实'], description: '类型。' },
        status: { type: 'string', enum: ['已落地', '进行中', '待验证', '搁置', '未做', '已回退', '已废弃'], description: '状态。' },
        anchor: { type: 'string', description: '文件::符号。' },
        why: { type: 'string', description: '原因。' },
        background: { type: 'string', description: '背景。' },
        change: { type: 'string', description: '改动。' },
        tradeoff: { type: 'string', description: '取舍。' },
        repo: { type: 'string', description: '仓。' },
        commit: { type: 'string', description: '提交。' },
        verify: { type: 'string', description: '验收。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '≥2词。' },
        signals: { type: 'array', items: { type: 'string' }, description: '报错词。' },
        precondition: { type: 'string', description: '前置。' },
        contract: { type: 'string', enum: ['guaranteed', 'best-effort', 'known-limitation', 'out-of-scope'], description: '契约。' },
        authority: { type: 'string', enum: ['operator', 'agent', 'tool'], description: '权威。' },
        scope: { type: 'object', description: '作用域。' },
        appliesWhen: { type: 'array', items: { type: 'string' }, description: '适用条件。' },
        notWhen: { type: 'array', items: { type: 'string' }, description: '排除条件。' },
        actor: { type: 'string', description: '主体。' },
        actorKind: { type: 'string', enum: ['person', 'agent', 'tool', 'unknown'], description: '主体类。' },
        occurredAt: { type: 'string', description: '发生时。' },
        effectiveFrom: { type: 'string', description: '生效时。' },
        requirement: { type: 'string', description: '需求ID。' },
        force: { type: 'boolean', description: '强写。' },
      },
      required: ['title', 'type', 'status', 'anchor', 'why'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          entryId: { type: 'string' },
          refused: { type: 'boolean' },
          verdict: { type: 'string' },
          collidesWith: { type: 'array', items: { type: 'string' } },
          conflictWith: { type: 'array', items: { type: 'string' } },
          machineVerified: { type: 'boolean' },
          verifiedBy: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const root = readRoot(args, exec)
      const stats = statsRegistry.get(root)
      stats.recordCall('ledger_add')
      const manager = new LedgerManager(root)
      const today = localDayOf()
      const day = today.replace(/-/g, '')
      const existing = readEntries(root)
      const used = new Set(existing.map((entry) => entry.id))
      let sequence = existing.length + 1
      let entryId = `CL-${day}-${String(sequence).padStart(2, '0')}`
      while (used.has(entryId)) {
        sequence += 1
        entryId = `CL-${day}-${String(sequence).padStart(2, '0')}`
      }

      // Refuse to record the same symbol twice as outstanding work.
      //
      // This is where a ledger rots: one function gets "landed" four times, the
      // entries dilute each other, retrieval stops pointing at the real decision,
      // and the next round redoes the work. A deterministic refusal is worth far
      // more here than any scoring model, because duplicates are a fact, not a
      // probability.
      // A requirement must exist before an entry may point at it. Refusing here
      // keeps the "directory" honest: a dangling id is worse than no id, because
      // the index would link to a file that never existed.
      const requirement = typeof args?.requirement === 'string' ? args.requirement.trim() : ''
      if (requirement.length > 0) {
        if (!isValidRequirementId(requirement)) {
          return { ok: false, root, message: `需求 ID 格式错误：${requirement}（需 RQ-YYYYMMDD-NN）。` }
        }
        if (!existsSync(requirementPath(root, requirement))) {
          return {
            ok: false,
            root,
            message: `需求 ${requirement} 不存在：${requirementPath(root, requirement)}\n先调用 ledger_requirement action=create 建需求，再入册。`,
          }
        }
      }

      const newAnchor = String(args.anchor)
      if (hasLineNumberAnchor(newAnchor)) {
        stats.recordAddResult(false, false)
        return {
          ok: false,
          refused: true,
          verdict: 'line-number-banned',
          root,
          message: `拒绝入册：锚点「${newAnchor}」包含行号（行号极易腐烂），请改用「文件::符号」格式（如 lib/foo.js::fn）。`,
        }
      }
      const newPaths = anchorPathsOf(newAnchor)
      const newSymbol = symbolOf(newAnchor)

      // Authority boundary (arXiv 2611.32195 & Loom #1777):
      // agent channel (including MCP across Claude/Codex) may never forge `authority: 'operator'`.
      const requestedAuth = typeof args?.authority === 'string' && args.authority.trim().length > 0
        ? args.authority.trim()
        : 'agent'
      const channel = typeof exec?.channel === 'string' ? exec.channel : (exec?.agent ? 'dsh' : 'local')
      const isHumanChannel = channel !== 'mcp' && (exec?.isByPerson === true || exec?.operator === true)
      if (requestedAuth === 'operator' && !isHumanChannel) {
        stats.recordAddResult(false, false)
        return {
          ok: false,
          refused: true,
          verdict: 'authority-denied',
          root,
          message: '拒绝入册：agent/MCP 通道不得写入 authority="operator"，请改用 agent/tool 或通过本地 CLI (`npx dsh-memledger add --operator`) 人工确认。',
        }
      }
      const platformTag = typeof exec?.platform === 'string' && exec.platform ? exec.platform : ''
      const authoredBy = requestedAuth === 'operator'
        ? (typeof exec?.operatorId === 'string' && exec.operatorId
          ? `operator:${exec.operatorId}`
          : (channel === 'cli' ? 'operator:cli' : 'operator:local'))
        : (exec?.agent?.id
          ? `agent:${String(exec.agent.id).slice(0, 24)}`
          : (channel === 'mcp' ? `${requestedAuth}:mcp${platformTag ? `(${platformTag})` : ''}` : requestedAuth))
      const authorSource = requestedAuth === 'operator' ? 'human' : 'auto'
      const rawSessionId = typeof exec?.agent?.session?.id === 'string'
        ? exec.agent.session.id
        : (typeof exec?.sessionId === 'string' ? exec.sessionId : '')
      const explicitActorKind = typeof args?.actorKind === 'string' ? args.actorKind.trim() : ''
      const actorKind = explicitActorKind || (
        requestedAuth === 'operator' && isHumanChannel
          ? 'person'
          : (exec?.agent || channel === 'mcp' ? 'agent' : (requestedAuth === 'tool' ? 'tool' : 'unknown'))
      )
      const actor = typeof args?.actor === 'string' && args.actor.trim().length > 0
        ? args.actor.trim()
        : (actorKind === 'person' ? authoredBy : (exec?.agent?.id ? String(exec.agent.id) : (actorKind === 'unknown' ? 'unknown' : authoredBy)))

      // Scope extraction & confinement (arXiv 2612.07857):
      // agent/MCP channel may narrow scope, never widen beyond exec context scopeKeys.
      const ctxScopeKeys = Array.isArray(exec?.scopeKeys)
        ? exec.scopeKeys.map((k) => String(k).trim()).filter(Boolean)
        : Array.isArray(exec?.clientInfo?.scopeKeys)
          ? exec.clientInfo.scopeKeys.map((k) => String(k).trim()).filter(Boolean)
          : []
      let resolvedScope = normalizeScope(args?.scope)
      if (!isHumanChannel && ctxScopeKeys.length > 0) {
        const ctxSet = new Set(ctxScopeKeys)
        if (resolvedScope && resolvedScope.keys.length > 0) {
          const extraKeys = resolvedScope.keys.filter((k) => !ctxSet.has(k))
          if (extraKeys.length > 0) {
            stats.recordAddResult(false, false)
            return {
              ok: false,
              refused: true,
              verdict: 'scope-denied',
              root,
              message: `拒绝入册：agent/MCP 通道不得放宽作用域超出当前上下文（越界键：${extraKeys.join(', ')}）。`,
            }
          }
        } else {
          resolvedScope = { ...(resolvedScope || {}), keys: ctxScopeKeys }
        }
      }

      // 「结案 CL-…」：与旧结论冲突时的显式挂钩。
      const supersedes = supersededIdsInText(`${args.title}\n${args.why}\n${args.change}`)[0] ?? ''
      if (supersedes.length > 0) {
        const targetEntry = existing.find((entry) => entry.id === supersedes)
        if (!targetEntry) {
          return {
            ok: false,
            root,
            message:
              `正文里点名要结案的条目不存在：${supersedes}\n` +
              '先用 ledger_search 确认旧条目 id，再在标题/为什么里写「结案 CL-…」。',
          }
        }
        if (authorityRank(targetEntry.authority || 'agent') > authorityRank(requestedAuth)) {
          stats.recordAddResult(false, false)
          return {
            ok: false,
            refused: true,
            verdict: 'needs-human-confirm',
            root,
            message:
              `拒绝取代：条目 ${supersedes} 权威等级为「${targetEntry.authority}」，` +
              `高于当前写入等级「${requestedAuth}」，需人工确认（needs-human-confirm）才可退役。`,
          }
        }
        if (targetEntry.scope) {
          const inherited = inheritScope(targetEntry.scope, resolvedScope)
          if (!inherited.ok) {
            stats.recordAddResult(false, false)
            return {
              ok: false,
              refused: true,
              verdict: 'scope-widened-denied',
              root,
              message: `拒绝取代：${inherited.reason}（需人工显式审批放宽作用域）。`,
            }
          }
          resolvedScope = inherited.scope
        }
      }

      // Contract bookkeeping: a landed decision that no case covers is a promise
      // nobody can re-check. Say so at the moment the entry is written, when the
      // author still remembers what "correct" looked like.
      const coveredHits = newPaths.length > 0 ? casesCovering(root, newPaths) : []
      const program = programOfEntry(root, { repo: args.repo, anchor: newAnchor }) ||
        (coveredHits.length > 0 ? coveredHits[0].program : '')
      const suite = program ? loadSuite(root, program) : null
      const activeCases = suite ? suite.cases.filter((entry) => entry.status !== 'retired') : []
      const coveringCases = activeCases.filter((entry) =>
        entry.covers.some((cover) => newPaths.some((path) => samePath(coverRootPath(program, cover), path))),
      )
      const lastProgramRun = suite ? latestRun(root, program) : null
      const explicitVerify = typeof args.verify === 'string' && args.verify.trim().length > 0 ? args.verify.trim() : ''
      const autoVerify =
        !explicitVerify && suite
          ? coveringCases.length > 0
            ? `契约 ${coveringCases.slice(0, 3).map((entry) => entry.id).join('/')}` +
              (lastProgramRun ? ` · ${lastProgramRun.passed}/${lastProgramRun.total} 通过 · ${lastProgramRun.score} 分` : '（未跑分）')
            : `契约套件 ${activeCases.length} 例（未覆盖本锚点）`
          : ''
      const OUTSTANDING = ['已落地', '进行中', '待验证']
      const collisions = existing.filter((entry) => {
        if (!OUTSTANDING.includes(entry.status)) return false
        if (String(args.status) === '已回退' || String(args.status) === '已废弃') return false
        const paths = anchorPathsOf(entry.anchor)
        if (!paths.some((path) => newPaths.some((target) => samePath(path, target)))) return false
        return symbolOf(entry.anchor) === newSymbol
      })

      // Sub-items of the same requirement are rounds of one request, not a
      // repeat of one decision: allow them (12 and 13 of this very ledger are
      // both DashboardPanel changes under one "dashboard is empty" request).
      // Anything from another requirement — or from before requirements existed
      // — still blocks, because that is where re-doing work hides.
      const stableRepair = (entry) => requirement.length > 0 && entry.requirement === requirement
      const blocking = collisions.filter((entry) => !stableRepair(entry))
      const continuation = collisions.length - blocking.length

      if (blocking.length > 0 && args?.force !== true) {
        const detail = blocking
          .slice(0, 4)
          .map((entry) => `  ${entry.id}[${entry.status}] ${String(entry.why).slice(0, 90)}`)
          .join('\n')
        stats.recordAddResult(false, true)
        return {
          ok: false,
          refused: true,
          root,
          collidesWith: blocking.map((entry) => entry.id),
          message:
            `拒绝入册：${newPaths[0] ?? newAnchor}${newSymbol ? '::' + newSymbol : ''} 已有 ${blocking.length} 条未回退记录：\n` +
            detail +
            '\n若这次确实与上次不同，请在「为什么」里写清差异，并传 force: true；' +
            '若它是同一条诉求的后续子项，先建需求（ledger_requirement）再用 requirement 入册。' +
            (continuation > 0 ? `\n（另有 ${continuation} 条同需求子项，已视为后续轮次，不构成重复。）` : ''),
        }
      }
      const continuationNote = continuation > 0
        ? `\n（同一需求 ${requirement} 内已有 ${continuation} 条子项，本条按后续轮次入册。）`
        : ''

      const approvalTimestamp = new Date().toISOString()
      const appliesWhen = Array.isArray(args?.appliesWhen)
        ? args.appliesWhen.map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      const notWhen = Array.isArray(args?.notWhen)
        ? args.notWhen.map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      const occurredAt = typeof args?.occurredAt === 'string' && args.occurredAt.trim().length > 0
        ? args.occurredAt.trim()
        : ''
      const effectiveFrom = typeof args?.effectiveFrom === 'string' && args.effectiveFrom.trim().length > 0
        ? args.effectiveFrom.trim()
        : ''
      const gitMeta = currentGitMeta(root)
      const rawBase = {
        id: entryId,
        title: String(args.title),
        date: today,
        type: args.type,
        status: args.status,
        repo: typeof args.repo === 'string' && args.repo.length > 0 ? args.repo : '本仓',
        requirement,
        supersedes,
        authority: requestedAuth,
        authoredBy,
        authorSource,
        contract: typeof args?.contract === 'string' ? args.contract.trim() : '',
        precondition: typeof args?.precondition === 'string' ? args.precondition.trim() : '',
        signals: Array.isArray(args?.signals) ? normalizeEvidenceRefs(args.signals) : [],
        background: typeof args.background === 'string' && args.background.length > 0 ? args.background : String(args.title),
        change: typeof args.change === 'string' && args.change.length > 0 ? args.change : String(args.title),
        why: String(args.why),
        tradeoff: typeof args.tradeoff === 'string' && args.tradeoff.length > 0 ? args.tradeoff : '无',
        anchor: String(args.anchor),
        commit: typeof args.commit === 'string' && args.commit.length > 0 ? args.commit : gitMeta.commit,
        ...(gitMeta.branch ? { branch: gitMeta.branch } : {}),
        verify: explicitVerify || autoVerify || '自动记录',
        probe: '',
        keywords: Array.isArray(args.keywords) ? args.keywords.map(String) : [],
        ...(resolvedScope ? { scope: resolvedScope } : {}),
        ...(appliesWhen.length > 0 ? { appliesWhen } : {}),
        ...(notWhen.length > 0 ? { notWhen } : {}),
        ...(actor ? { actor } : {}),
        actorKind,
        ...(rawSessionId ? { sessionId: rawSessionId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        ...(effectiveFrom ? { effectiveFrom } : {}),
      }
      const secCfg = readWorkspaceSecurityConfig(root)
      if (secCfg.strictSecretBlock === true) {
        const probeTexts = [
          rawBase.title,
          rawBase.background,
          rawBase.change,
          rawBase.why,
          rawBase.tradeoff,
          rawBase.verify,
          ...(rawBase.signals || []),
        ]
        if (probeTexts.some((t) => containsSecret(t, { redactPrivateNet: secCfg.redactPrivateNet }))) {
          stats.recordAddResult(false, false)
          return {
            ok: false,
            refused: true,
            verdict: 'secret-blocked',
            root,
            message: '拒绝入册：当前仓库启用了严格保密模式（strictSecretBlock），检测到未脱敏凭据或私网敏感信息，请清理后再写入。',
          }
        }
      }
      const basePayload = redactEntryFields(rawBase, { redactPrivateNet: secCfg.redactPrivateNet })
      const entryPayload = requestedAuth === 'operator' && isHumanChannel
        ? {
            ...basePayload,
            approval: 'approved',
            approvedBy: authoredBy,
            approvedAt: approvalTimestamp,
            approvedSha256: canonicalEntryHash(basePayload),
          }
        : {
            ...basePayload,
            approval: 'pending',
          }

      let outcome = manager.add(entryPayload)
      for (let retry = 0; !outcome.success && outcome.duplicateId && retry < 5; retry += 1) {
        const latest = readEntries(root)
        const latestUsed = new Set(latest.map((entry) => entry.id))
        let seq = latest.length + 1
        let nextId = `CL-${day}-${String(seq).padStart(2, '0')}`
        while (latestUsed.has(nextId)) {
          seq += 1
          nextId = `CL-${day}-${String(seq).padStart(2, '0')}`
        }
        entryId = nextId
        const retryBase = { ...basePayload, id: entryId }
        const retryPayload = requestedAuth === 'operator' && isHumanChannel
          ? { ...retryBase, approval: 'approved', approvedBy: authoredBy, approvedAt: approvalTimestamp, approvedSha256: canonicalEntryHash(retryBase) }
          : { ...retryBase, approval: 'pending' }
        outcome = manager.add(retryPayload)
      }

      if (!outcome.success) {
        if (outcome.errorCode === 'WRITE_NOT_LANDED' || outcome.error === 'WRITE_NOT_LANDED') {
          stats.recordWriteNotLanded()
          stats.recordWriteConflict(entryId, 'WRITE_NOT_LANDED')
          stats.recordAddResult(false, false)
          return {
            ok: false,
            root,
            verdict: 'write-not-landed',
            message: '写入未落地：台账回查不到该条目（已记入待核对清单，请重跑或运行 ledger_map 查看）',
          }
        }
        stats.recordWriteConflict(entryId, String(outcome.error ?? 'validation-failed'))
        stats.recordAddResult(false, false)
        return { ok: false, root, message: '入册失败：' + String(outcome.error ?? '校验未通过') }
      }
      stats.recordAddResult(true, false)
      let autoVerifiedRec = null
      if (
        suite &&
        coveringCases.length > 0 &&
        lastProgramRun &&
        lastProgramRun.failed === 0 &&
        lastProgramRun.passed > 0 &&
        requestedAuth !== 'operator'
      ) {
        try {
          const caseResults = new Map((lastProgramRun.cases ?? []).map((c) => [c.id, c]))
          const allCoveringPassed = coveringCases.every((c) => caseResults.get(c.id)?.ok === true)
          if (allCoveringPassed) {
            const persisted = manager.readPrimaryEntries().find((e) => e.id === entryId)
            if (persisted) {
              autoVerifiedRec = writeMachineVerified(root, persisted, {
                verifiedBy: 'suite',
                evidence: `${program} (${lastProgramRun.passed}/${lastProgramRun.total}, ${lastProgramRun.score}分)`,
                promotedStatus: persisted.status === '待验证' ? '已落地' : '',
              })
            }
          }
        } catch {
          // best-effort machine verification
        }
      }
      const warnings = []
      try {
        writeRecallExport(root)
      } catch (err) {
        stats.recordRecallExportFailed()
        warnings.push('召回导出刷新失败：' + (err instanceof Error ? err.message : String(err)))
      }

      // ML online learning: check if this anchor was previously warned by ledger_check
      try {
        const model = modelRegistry.get(root)
        if (model) {
          // Find recent check events for this anchor
          const checkEvents = stats.recentEvents.filter(
            (event) => event.tool === 'ledger_check_ml' && event.features &&
              newPaths.some((path) => samePath(event.target || '', path))
          )
          if (checkEvents.length > 0) {
            if (args?.force !== true) {
              stats.recordAdopted(1)
              stats.recordInfluenced(1)
              for (const ev of checkEvents) {
                if (ev.entryId && ev.entryId !== '__unrecorded__') {
                  try { manager.markEntryAdopted(ev.entryId, resolvedScope?.keys || []) } catch { /* best-effort */ }
                }
              }
            }
            stats.recordCheckOutcome(
              checkEvents.map((e) => e.entryId),
              args?.force === true,
            )
            for (const event of checkEvents) {
              // force = user overrode the warning → check was a false positive (label=0)
              // no force = user accepted the warning → check was relevant (label=1)
              const isForced = args?.force === true
              const label = isForced ? 0 : 1
              model.update(event.features, label, {
                source: isForced ? 'add-force' : 'add-accept',
                weight: 1.0,
              })
            }
            // Save the model: aggressively near the ready threshold (15-25),
            // at the threshold itself, or periodically every 5 updates
            if ((model.sampleCount >= 15 && model.sampleCount <= 25) ||
                model.sampleCount % 5 === 0) {
              model.save(root)
            }
          }
        }
      } catch {
        // ML feedback is best-effort; never block add
      }

      let linkNote = ''
      if (requirement.length > 0) {
        const link = linkSubitem(root, requirement, entryId, String(args.title), String(args.status) === '已落地')
        linkNote = link.ok
          ? `\n已挂到需求 ${requirement} 的子项清单。`
          : `\n（需求子项挂载失败：${link.reason}）`
      }
      // 与更早的肯定式记录冲突 → 提醒（不拦）：**更新的否定结论未必正确**。
      const conflict = findConflictingEarlier(existing, {
        ...args,
        id: entryId,
        date: today,
        title: String(args.title),
        background: typeof args.background === 'string' ? args.background : String(args.title),
        change: typeof args.change === 'string' ? args.change : String(args.title),
      })
      const conflictNote = conflict
        ? `\n⚠️ 与更早的 ${conflict.id} 在同一主体上结论相反（它当时记的是「${String(conflict.title).slice(0, 60)}」）：` +
          `\n   更新的否定结论未必正确 —— 先复跑复核命令再信；确认旧的对，就在标题里写「结案 ${conflict.id}」把它显式废掉。`
        : ''
      const contractNotes = []
      const verifyLine = explicitVerify || autoVerify
      if (suite && String(args.status) === '已落地') {
        if (coveringCases.length === 0 && !(newPaths.length > 0 && newPaths.every(isTestPath))) {
          contractNotes.push(
            `📋 契约欠账：${program} 已落地但没有任何用例覆盖 ${newAnchor}——补一条（ledger_suite add）才能挡住以后改回。`,
          )
        }
        if (lastProgramRun && lastProgramRun.failed > 0) {
          const failedIds = (lastProgramRun.cases ?? []).filter((entry) => !entry.ok).map((entry) => entry.id)
          contractNotes.push(
            `⚠️ ${program} 最近一次跑分 ${lastProgramRun.passed}/${lastProgramRun.total}` +
              (failedIds.length > 0 ? `（红：${failedIds.join('、')}）` : '') +
              '，确认这些不是本次改动带出来的。',
          )
        }
      }
      if (suite && String(args.status) === '已回退') {
        const antibodyCases = activeCases.filter((c) =>
          (c.weight ?? 1) >= 5 &&
          (c.from === entryId || coveringCases.some((cc) => cc.id === c.id))
        )
        if (antibodyCases.length === 0 && !(newPaths.length > 0 && newPaths.every(isTestPath))) {
          contractNotes.push(
            `🚨 倒车免疫警报：检测到「已回退」条目，系统尚未建立对应防倒车抗体！请补一条权重 5 的契约用例锁住破坏场景：\n` +
            `  ledger_suite action=add weight=5 from="${entryId}" title="防倒车契约：${args.title}" covers=["${newAnchor}"]`
          )
        }
      }
      const collisionConflictNote = Array.isArray(outcome.conflictWith) && outcome.conflictWith.length > 0
        ? `\n⚡ 冲突保留：与既有决策 ${outcome.conflictWith.join('、')} 锚点相同但结论不同，已保留两条（conflict=true）待人核实。`
        : ''
      // 12-09 #1: surface conflict with earlier revoked/shelved entries sharing anchor or keywords
      const newKws = new Set((basePayload.keywords || []).map((k) => k.toLowerCase()))
      const revokedRelated = existing.filter((e) => {
        if (!REVOKED_STATUSES.has(e.status)) return false
        if (supersedes && e.id === supersedes) return false
        const sameAnchor = anchorPathsOf(e.anchor).some((p) => newPaths.some((np) => samePath(p, np)))
        const kwHit = Array.isArray(e.keywords) && e.keywords.some((k) => newKws.has(String(k).toLowerCase()))
        return sameAnchor || kwHit
      })
      const revokedNote = revokedRelated.length > 0
        ? `\n⚠️ 本条与已撤回/搁置条目 ${revokedRelated.slice(0, 3).map((e) => e.id).join('、')} 相关，请确认是否重新引入旧方案。`
        : ''
      const coverageHint = appliesWhen.length === 0 && notWhen.length === 0
        ? '\n💡 提示：本条未声明适用条件（appliesWhen），将按全局路径生效。'
        : ''
      const autoVerifyNote = autoVerifiedRec
        ? `\n🤖 已通过契约自动验签（${program}：${autoVerifiedRec.evidence}）`
        : ''
      return {
        ok: true,
        root,
        entryId,
        ...(autoVerifiedRec ? { machineVerified: true, verifiedBy: autoVerifiedRec.verifiedBy } : {}),
        ...(Array.isArray(outcome.conflictWith) && outcome.conflictWith.length > 0 ? { conflictWith: outcome.conflictWith } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        message:
          `已入册 ${entryId}：${basePayload.title}` +
          continuationNote +
          linkNote +
          conflictNote +
          revokedNote +
          collisionConflictNote +
          coverageHint +
          autoVerifyNote +
          (verifyLine ? `\n验收：${verifyLine}` : '') +
          (contractNotes.length > 0 ? '\n' + contractNotes.join('\n') : '') +
          (warnings.length > 0 ? '\n⚠️ ' + warnings.join('；') : ''),
      }
    },
  }
}
