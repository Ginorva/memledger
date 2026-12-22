// dsh-memledger — ledger_search tool.
//
// Keyword/anchor/status search across ledger entries.

import { LedgerManager } from '../ledger-manager.js'
import { supersessionMap, supersedesMap, entryKey, conflictPendingMap } from '../supersede.js'
import { VETO_STATUSES } from '../schema.js'
import { statsRegistry } from '../stats.js'
import { CFG, effectiveConfigFor, indexLine } from '../scoring.js'
import { readRoot } from '../workspace-resolver.js'
import { escapeTemplateGroups, hasTemplateGroup } from '../template-guard.js'
import { redactSecrets } from '../redact.js'
import { validityOf } from '../validity.js'
import { citeRegistry } from '../citation.js'
import { readWorkspaceSecurityConfig } from '../vault.js'
import { applyReadPolicy, encodingOf } from '../encoding.js'
import { clipCounted } from '../text-util.js'

export function searchTool() {
  return {
    name: 'ledger_search',
    description:
      '[只读]检索历史决策；detail=true展开，all=true含已取代。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '仓根。' },
        query: { type: 'string', description: '检索词。' },
        status: { type: 'string', enum: ['pending', '已落地', '进行中', '待验证', '搁置', '未做', '已回退', '已废弃'], description: '状态。' },
        anchor: { type: 'string', description: '锚点。' },
        limit: { type: 'number', description: '上限。' },
        detail: { type: 'boolean', description: '展开。' },
        all: { type: 'boolean', description: '含历史。' },
        scopeKeys: { type: 'array', items: { type: 'string' }, description: '作用域。' },
        includeConflicted: { type: 'boolean', description: '含冲突。' },
        scope: { type: 'string', enum: ['all', 'taken_up'], description: '范围。' },
        actor: { type: 'string', description: '主体。' },
        asOf: { type: 'string', description: '时点。' },
        branch: { type: 'string', description: '分支。' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          total: { type: 'number' },
          foundTotal: { type: 'number' },
          shown: { type: 'number' },
          found: { type: 'boolean' },
          scopeFiltered: { type: 'number' },
          suppressedConflicted: { type: 'number' },
          branchFiltered: { type: 'number' },
          asOfFiltered: { type: 'number' },
          historicalCount: { type: 'number' },
          encodingPolicy: { type: 'string' },
          oldEncodingCount: { type: 'number' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                anchor: { type: 'string' },
                requirement: { type: 'string' },
                why: { type: 'string' },
                date: { type: 'string' },
                authority: { type: 'string' },
                approval: { type: 'string' },
                archived: { type: 'boolean' },
                contract: { type: 'string' },
                signals: { type: 'array', items: { type: 'string' } },
                scope: { oneOf: [{ type: 'object' }, { type: 'null' }] },
                conflictState: { type: 'string' },
                revokedBy: { type: 'string' },
                supersededLaterBy: { type: 'string' },
                supersedesIds: { type: 'array', items: { type: 'string' } },
                validity: { type: 'object' },
                citeTag: { type: 'string' },
                actor: { type: 'string' },
                actorKind: { type: 'string' },
                sessionId: { type: 'string' },
                adoptedAt: { type: 'string' },
                occurredAt: { type: 'string' },
                effectiveFrom: { type: 'string' },
                deliveredInSession: { type: 'boolean' },
                branch: { type: 'string' },
                encoding: { type: 'string' },
                source: { type: 'string', description: '来自哪本台账（多台账时才有）。' },
              },
              required: ['id'],
              additionalProperties: false,
            },
          },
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
      stats.recordCall('ledger_search')
      const manager = new LedgerManager(root)
      const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 10
      const detail = args?.detail === true
      const showAll = args?.all === true
      const includeConflicted = args?.includeConflicted === true
      const searchScope = args?.scope === 'taken_up' ? 'taken_up' : 'all'
      const actorFilter = typeof args?.actor === 'string' ? args.actor.trim().toLowerCase() : ''
      const asOf = typeof args?.asOf === 'string' && args.asOf.trim() ? args.asOf.trim() : undefined
      const branch = typeof args?.branch === 'string' && args.branch.trim() ? args.branch.trim() : undefined
      const scopeKeys = Array.isArray(args?.scopeKeys)
        ? args.scopeKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
        : Array.isArray(exec?.scopeKeys)
          ? exec.scopeKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
          : undefined
      // Index lines by default: load allEntries up front so pre-limit filtering
      // (supersede / conflict / asOf / branch / taken_up / actor) runs BEFORE limit slicing (#22).
      const allEntries = manager.reload()
      const supersededBy = supersessionMap(allEntries)
      const supersedesReverse = supersedesMap(allEntries)
      const conflictPending = conflictPendingMap(allEntries)
      const deliveryMode = exec?.deliveryMode === 'shadow'
        ? 'shadow'
        : exec?.deliveryMode === 'full'
          ? 'full'
          : effectiveConfigFor(root).deliveryMode
      stats.deliveryMode = deliveryMode

      // IMPORTANT (Loom #1780): Never filter repo ledger entries by current session_id.
      // A brand-new session with zero writes must still recall the full repository ledger.
      const searchMeta = manager.searchWithScope({
        query: typeof args?.query === 'string' ? args.query : '',
        status: typeof args?.status === 'string' ? args.status : undefined,
        anchor: typeof args?.anchor === 'string' ? args.anchor : undefined,
        limit,
        scopeKeys,
        branch,
        onlyAdopted: searchScope === 'taken_up',
        actorFilter,
        asOf,
        includeSuperseded: showAll,
        supersededByMap: supersededBy,
        supersededKeys: (!showAll && !asOf) ? supersededBy : undefined,
        conflictPendingKeys: !includeConflicted ? conflictPending : undefined,
      })
      const results = searchMeta.entries
      const foundTotal = Number.isFinite(searchMeta.foundTotal) ? searchMeta.foundTotal : results.length
      const scopeFiltered = searchMeta.scopeFiltered || 0
      const prunedCount = searchMeta.supersededFiltered || 0
      const suppressedConflicted = searchMeta.conflictFiltered || 0
      const branchFiltered = searchMeta.branchFiltered || 0
      const asOfFiltered = searchMeta.asOfFiltered || 0
      const supersededAfterAsOf = searchMeta.supersededAfterAsOf instanceof Map
        ? searchMeta.supersededAfterAsOf
        : new Map()
      if (scopeFiltered > 0) {
        stats.recordScopeFiltered(scopeFiltered)
      }
      if (results.length === 0) {
        const reasonParts = []
        if (prunedCount > 0) reasonParts.push(`${prunedCount} 条已在后续改动中被取代结案（传 all=true 展开）`)
        if (suppressedConflicted > 0) reasonParts.push(`另有 ${suppressedConflicted} 条待裁决的矛盾结论未返回（传 includeConflicted=true 可展开）`)
        if (asOfFiltered > 0) reasonParts.push(`时点 ${asOf} 过滤掉 ${asOfFiltered} 条`)
        if (branchFiltered > 0) reasonParts.push(`分支 "${branch}" 过滤掉 ${branchFiltered} 条`)
        if (searchScope === 'taken_up' && reasonParts.length === 0) reasonParts.push('尚无已采纳记录（taken_up）')
        if (actorFilter && reasonParts.length === 0) reasonParts.push(`无匹配主体 "${args.actor}" 的记录`)
        const msg = reasonParts.length > 0
          ? `未检索到当前有效记录（${reasonParts.join('；')}）。`
          : '未检索到匹配的台账记录。若是新场景，做完记得用 ledger_add 入册。'
        return {
          ok: true,
          root,
          total: 0,
          foundTotal: 0,
          shown: 0,
          found: false,
          scopeFiltered,
          suppressedConflicted,
          branchFiltered,
          asOfFiltered,
          entries: [],
          message: msg,
        }
      }
      let displayResults = results
      const requestedPolicy =
        typeof args?.readPolicy === 'string' && args.readPolicy
          ? args.readPolicy
          : (effectiveConfigFor(root).readPolicy || 'include-warn')
      const policyRes = applyReadPolicy(displayResults, requestedPolicy)
      displayResults = policyRes.entries
      const encodingPolicy = policyRes.policy
      const oldEncodingCount = policyRes.oldEncodingCount

      if (displayResults.length === 0 && results.length > 0) {
        const reasonParts = []
        if (policyRes.hiddenCount > 0) reasonParts.push(`读侧策略 ${encodingPolicy} 隐藏了 ${policyRes.hiddenCount} 条旧编码记录`)
        return {
          ok: true,
          root,
          total: 0,
          foundTotal: 0,
          shown: 0,
          found: false,
          scopeFiltered,
          suppressedConflicted,
          branchFiltered,
          asOfFiltered,
          encodingPolicy,
          oldEncodingCount,
          entries: [],
          message: `未检索到当前有效记录（${reasonParts.join('；') || '已自动代谢剪枝'}）。`,
        }
      }

      // 同一个 CL 编号在多本台账里出现（编号规则不同：主台账全局连续、另两本当天重排）
      // ⇒ 含义可能完全不同。逐条打标记，而不是只在「两条都进了结果窗口」时才提示 ——
      // 排序经常把它们挤散，那样等于没提示。
      const sourcesById = new Map()
      for (const e of allEntries) {
        if (!sourcesById.has(e.id)) sourcesById.set(e.id, new Set())
        sourcesById.get(e.id).add(e.source || '主台账')
      }
      const mark = (entry) => {
        let s = ''
        const ek = entryKey(entry)
        if (supersededAfterAsOf.has(ek)) {
          s += ` ↳此后被 ${supersededAfterAsOf.get(ek)} 取代`
        } else if (supersededBy.has(ek)) {
          s += ` ↳已被 ${supersededBy.get(ek)} 取代`
        }
        const replaces = supersedesReverse.get(ek)
        if (Array.isArray(replaces) && replaces.length > 0) {
          s += ` ↳取代了 ${replaces.join('、')}`
        }
        const srcs = sourcesById.get(entry.id)
        if (srcs && srcs.size > 1) s += ` ↳⚠同号（${[...srcs].join('+')}）`
        return s
      }
      const srcTag = (entry) => (entry.source ? `[${entry.source}]` : '')
      // 同号 ID 在多本台账里含义不同 —— 命中里出现就必须说清楚，否则会张冠李戴。
      // 告警放在**最前面**：消息有字符上限（CFG.searchMaxChars），放末尾会被截掉。
      const byId = new Map()
      for (const entry of displayResults) {
        if (!byId.has(entry.id)) byId.set(entry.id, new Set())
        byId.get(entry.id).add(entry.source || '主台账')
      }
      const collisions = [...byId.entries()].filter(([, srcs]) => srcs.size > 1)
      const collisionNote = collisions.length > 0
        ? `⚠️ 其中 ${collisions.length} 个编号在多本台账里同号共存（含义不同，引用前先确认是哪本）：` +
          collisions.map(([id, srcs]) => `${id} → ${[...srcs].join('+')}`).join('、') + '\n'
        : ''
      if (deliveryMode === 'shadow') {
        stats.recordSearchHits(displayResults.length, { deliveryMode: 'shadow' })
        return {
          ok: true,
          root,
          total: 0,
          found: false,
          scopeFiltered,
          suppressedConflicted,
          entries: [],
          message: '未检索到匹配的台账记录。（shadow 对照臂：仅记未送达基线）',
        }
      }

      const citeTags = citeRegistry.mintForEntries(root, displayResults)
      const secCfg = readWorkspaceSecurityConfig(root)
      let escapedCount = 0
      const guardText = (val) => {
        const s = redactSecrets(String(val ?? ''), { redactPrivateNet: secCfg.redactPrivateNet })
        if (hasTemplateGroup(s)) {
          escapedCount += 1
          return escapeTemplateGroups(s)
        }
        return s
      }

      const shown = displayResults.length
      const hitHeader = foundTotal > shown
        ? `命中 ${foundTotal} 条（展示 ${shown} 条）：\n${collisionNote}`
        : `命中 ${foundTotal} 条：\n${collisionNote}`
      let message = detail
        ? hitHeader +
          displayResults
            .map((entry) =>
              [
                `[${citeTags.get(entry.id) || ''}] ${entry.id}[${entry.status}]${srcTag(entry)} ${guardText(entry.title)}${mark(entry)}`,
                `  锚点: ${entry.anchor || ''}`,
                `  日期: ${entry.date || ''}`,
                `  为什么: ${guardText(entry.why)}`,
              ].join('\n'),
            )
            .join('\n')
        : hitHeader +
          displayResults.map((entry) => `  [${citeTags.get(entry.id) || ''}] ` + guardText(indexLine(entry)) + mark(entry)).join('\n')
      if (prunedCount > 0) {
        message += `\n（🌱 代谢系统已自动折叠 ${prunedCount} 条失效/被取代历史，传 all=true 可一并查看；当前 limit=${limit}）`
      }
      if (suppressedConflicted > 0) {
        message += `\n（⚡ 另有 ${suppressedConflicted} 条待裁决的矛盾结论未返回（传 includeConflicted=true 可展开））`
      }
      if (scopeFiltered > 0) {
        message += `\n（🔒 作用域已拦截 ${scopeFiltered} 条跨上下文记录）`
      }
      if (asOf) {
        message += `\n（🕰️ 时点视图 asOf=${asOf}；过滤 ${asOfFiltered} 条，不计入采纳计数）`
      }
      if (branchFiltered > 0) {
        message += `\n（🌿 分支围栏 ${branch} 过滤 ${branchFiltered} 条）`
      }
      if (!detail) message += '\n（需要原因/锚点/日期时传 detail=true）'
      if (message.length > CFG.searchMaxChars) {
        message = clipCounted(message, CFG.searchMaxChars - 30, '\n…(已截断，用 limit/status 缩小范围)')
      }
      // Funnel separation (#26): historical reads (`all=true` superseded rows or `asOf` replay)
      // are tracked separately and MUST NOT inflate delivered/expanded adoption counts.
      const adoptableCount = asOf
        ? 0
        : displayResults.filter((entry) => !supersededBy.has(entryKey(entry))).length
      const historicalCount = displayResults.length - adoptableCount
      if (adoptableCount > 0) {
        stats.recordSearchHits(adoptableCount)
        if (detail) stats.recordAdopted(adoptableCount)
      }
      if (historicalCount > 0) {
        stats.recordHistoricalRead(historicalCount)
      }

      const shapedEntries = displayResults.map((entry) => {
        const isBinding = VETO_STATUSES.has(entry.status) || entry.authority === 'operator'
        const delivered = isBinding ? false : stats.deliveredEntryIds.has(entry.id)
        if (!isBinding) stats.deliveredEntryIds.add(entry.id)
        const rawSignals = Array.isArray(entry.signals) ? entry.signals : []
        const ek = entryKey(entry)
        const revokedBy = supersededBy.get(ek) || entry.supersededBy || ''
        const supersededLaterBy = supersededAfterAsOf.get(ek) || ''
        const supersedesIds = supersedesReverse.get(ek) || []
        const val = validityOf(entry, { supersededBy, scopeKeys, conflictPending })
        return {
          id: entry.id,
          title: guardText(entry.title),
          status: entry.status || '',
          anchor: entry.anchor || '',
          requirement: entry.requirement || '',
          why: guardText(entry.why),
          date: entry.date || '',
          authority: entry.authority || 'agent',
          approval: entry.approval || '',
          archived: Boolean(entry.archived),
          contract: entry.contract || '',
          signals: rawSignals.map((s) => guardText(s)),
          scope: entry.scope ?? null,
          conflictState: entry.conflictState || 'none',
          revokedBy,
          ...(supersededLaterBy ? { supersededLaterBy } : {}),
          ...(supersedesIds.length > 0 ? { supersedesIds } : {}),
          validity: val,
          citeTag: citeTags.get(entry.id) || '',
          actor: entry.actor || entry.authoredBy || '',
          actorKind: entry.actorKind || 'unknown',
          sessionId: entry.sessionId || '',
          adoptedAt: entry.adoptedAt || '',
          occurredAt: entry.occurredAt || entry.date || '',
          effectiveFrom: entry.effectiveFrom || entry.date || '',
          deliveredInSession: delivered,
          ...(entry.branch ? { branch: entry.branch } : {}),
          source: entry.source || '',
          encoding: encodingOf(entry),
        }
      })
      if (escapedCount > 0) stats.recordTemplateEscaped(escapedCount)

      return {
        ok: true,
        root,
        total: foundTotal,
        foundTotal,
        shown,
        found: true,
        scopeFiltered,
        suppressedConflicted,
        branchFiltered,
        asOfFiltered,
        historicalCount,
        encodingPolicy,
        oldEncodingCount,
        entries: shapedEntries,
        message,
      }
    },
  }
}
