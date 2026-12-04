// dsh-memledger — ledger_check tool.
//
// Pre-change check: surfaces existing decisions for paths about to be modified.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LedgerManager } from '../ledger-manager.js'
import { anchorFreshness, anchorPathsOf, normalizePath, samePath, symbolOf } from '../anchors.js'
import { supersessionMap, entryKey, conflictingEntryKeys } from '../supersede.js'
import { DECAY_IMMUNE_STATUSES, VETO_STATUSES } from '../schema.js'
import { statsRegistry } from '../stats.js'
import { coverRootPath, latestRun, listSuites } from '../suite.js'
import { CFG, scoreEntry, indexLine, extractCheckFeatures } from '../scoring.js'
import { readRoot, ledgerPathOf, readEntries } from '../workspace-resolver.js'
import { modelRegistry } from '../ml-model.js'
import { ensureRecallExportFresh } from '../recall-export.js'
import { evaluateApproval } from '../approval.js'

const PENDING = ['未做', '搁置', '待验证', '已回退', '已废弃', '进行中']

function freshnessTierOf(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return 'fresh'
  const ts = new Date(dateStr).getTime()
  if (!Number.isFinite(ts)) return 'fresh'
  const days = Math.max(0, (Date.now() - ts) / 86400000)
  if (days >= 180) return 'lead'
  if (days >= 30) return 'aging'
  return 'fresh'
}

export function checkTool() {
  return {
    name: 'ledger_check',
    description:
      '[只读]仅改动路径可能有历史结论时在改前调；返回裁决、证据门与防倒车提示。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '仓根路径，省略自寻。' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '拟改动文件或目录列表。',
        },
        query: { type: 'string', description: '可选报错/符号/领域词。' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          hasLedger: { type: 'boolean' },
          risky: { type: 'number' },
          evidenceGate: {
            type: 'object',
            properties: {
              sufficient: { type: 'boolean' },
              missing: { type: 'array', items: { type: 'string' } },
              uncertainty: { type: ['string', 'null'] },
              binding: { type: 'array', items: { type: 'string' } },
              policyBoundary: { type: 'array', items: { type: 'string' } },
            },
            required: ['sufficient', 'missing', 'binding'],
            additionalProperties: false,
          },
          verdicts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                verdict: {
                  type: 'string',
                  enum: ['rollback-risk', 'anchor-rotated', 'already-done', 'repeated-repair', 'shelved', 'foreign-anchor', 'unrecorded'],
                },
                entries: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      status: { type: 'string' },
                      title: { type: 'string' },
                      why: { type: 'string' },
                      tradeoff: { type: 'string' },
                      anchor: { type: 'string' },
                      anchorAlive: { type: 'boolean' },
                      anchorStatus: { type: 'string', enum: ['alive', 'dead', 'unknown', 'none'] },
                      anchorFreshness: { type: 'string', enum: ['alive', 'renamed', 'gone', 'unknown', 'none'] },
                      nearestSymbol: { type: 'string' },
                      authority: { type: 'string', enum: ['operator', 'agent', 'tool'] },
                      authorityInferred: { type: 'boolean' },
                      approval: { type: 'string', enum: ['approved', 'pending', 'rejected', 'stale'] },
                      approvalInferred: { type: 'boolean' },
                      writtenBy: { type: 'string' },
                      freshnessTier: { type: 'string', enum: ['fresh', 'aging', 'lead'] },
                      conflict: { type: 'boolean' },
                      deliveredInSession: { type: 'boolean' },
                      commit: { type: 'string' },
                      date: { type: 'string' },
                    },
                    required: ['id', 'status'],
                    additionalProperties: false,
                  },
                },
                folded: { type: 'number' },
                superseded: { type: 'array', items: { type: 'string' } },
              },
              required: ['path', 'verdict'],
              additionalProperties: false,
            },
          },
          _telemetry: {
            type: 'object',
            properties: {
              totalEntries: { type: 'number' },
              matched: { type: 'number' },
              returned: { type: 'number' },
              folded: { type: 'number' },
              chars: { type: 'number' },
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
      stats.recordCall('ledger_check')
      const hasLedger = existsSync(ledgerPathOf(root))
      const entries = readEntries(root)
      const supersededBy = supersessionMap(entries)

      // Contract coverage: when a path is guarded by acceptance cases, the check
      // answer must say so — that is the difference between "we already fixed
      // this" and "we can prove it still works". One line per path, no detail.
      const suites = listSuites(root)
      const runCache = new Map()
      const lastRunOf = (program) => {
        if (!runCache.has(program)) runCache.set(program, latestRun(root, program))
        return runCache.get(program)
      }
      const contractHits = (target) => {
        const hits = []
        for (const suite of suites) {
          for (const c of suite.cases) {
            if (c.status === 'retired') continue
            if (c.covers.some((cover) => samePath(coverRootPath(suite.program, cover), target))) {
              hits.push({ program: suite.program, id: c.id, weight: c.weight ?? 1, from: c.from })
            }
          }
        }
        return hits
      }
      const contractsByPath = new Map()

      const targets = Array.isArray(args?.paths)
        ? args.paths.map((value) => normalizePath(value)).filter((value) => value.length > 0)
        : []
      if (targets.length === 0) {
        return { ok: false, root, hasLedger, risky: 0, verdicts: [], message: 'ledger_check 需要至少一个 paths 条目。' }
      }

      // P1: Per-call existsSync + anchorFreshness cache — avoids repeating
      // filesystem checks across multiple entries within one ledger_check invocation.
      const existsCache = new Map()
      const cachedExists = (path) => {
        if (existsCache.has(path)) return existsCache.get(path)
        const result = existsSync(path)
        existsCache.set(path, result)
        return result
      }
      const freshnessCache = new Map()
      const cachedAnchorFreshness = (anchorRoot, anchor) => {
        if (freshnessCache.has(anchor)) return freshnessCache.get(anchor)
        const res = anchorFreshness(anchorRoot, anchor)
        freshnessCache.set(anchor, res)
        return res
      }
      if (!hasLedger) {
        const unrecordedVerdicts = targets.map((path) => ({ path, verdict: 'unrecorded', entries: [] }))
        stats.recordCheckResult(unrecordedVerdicts, null)
        return {
          ok: true,
          root,
          hasLedger: false,
          risky: 0,
          evidenceGate: { sufficient: true, missing: [], uncertainty: null, binding: [], policyBoundary: [] },
          verdicts: unrecordedVerdicts,
          message: `该仓库还没有台账（${root}），所以无从查重。改动之后用 ledger_add 入册，下次就能查了。`,
        }
      }

      // Keep recall export fresh lazily on read if ledger changed
      ensureRecallExportFresh(root)
      const conflictingKeys = conflictingEntryKeys(entries)

      const extra = typeof args?.query === 'string' ? args.query.trim() : ''
      const verdicts = []
      let totalMatched = 0
      let totalReturned = 0
      let totalFolded = 0
      const gateMissing = new Set()
      const gateBinding = new Set()
      const gatePolicyBoundary = []
      const gatePolicySeen = new Set()

      for (const target of targets) {
        const matched = entries.filter((entry) => anchorPathsOf(entry.anchor).some((path) => samePath(path, target)))
        totalMatched += matched.length

        // One question, one answer: entries a later entry already replaced are
        // folded into a count instead of competing with the live one.
        const supersededTargets = matched
          .filter((entry) => supersededBy.has(entryKey(entry)))
          .map((entry) => entry.id)
        const liveMatched = matched.filter((entry) => !supersededBy.has(entryKey(entry)))

        // v2: Score and sort entries, apply threshold
        const scored = liveMatched.map((entry) => {
          const fresh = cachedAnchorFreshness(root, entry.anchor)
          const status = fresh.pathStatus
          const tier = freshnessTierOf(entry.date)
          const hasExplicitAuth = Boolean(entry.authority)
          const authority = entry.authority || 'agent'
          const writtenBy = entry.authoredBy || (authority === 'operator' ? 'operator' : 'agent')
          const approvalEval = evaluateApproval(entry)
          const isBinding = VETO_STATUSES.has(entry.status) || authority === 'operator' || approvalEval.state === 'approved'
          const isConflict = Boolean(entry.conflict) || conflictingKeys.has(entryKey(entry))
          const deliveredInSession = isBinding ? false : stats.deliveredEntryIds.has(entry.id)

          const mlCtx = {
            anchorFreshnessState: fresh.state,
            freshnessTier: tier,
          }

          // Extract ML features for this entry and record to recentEvents
          let mlFeatures = null
          try {
            mlFeatures = extractCheckFeatures(entry, target, mlCtx)
            stats.recentEvents.push({
              tool: 'ledger_check_ml',
              ts: Date.now(),
              entryId: entry.id,
              target,
              features: mlFeatures,
            })
            if (stats.recentEvents.length > 50) stats.recentEvents.shift()
          } catch {
            // ML feature extraction is best-effort
          }

          // Collect evidence-gate findings
          if (isBinding) {
            gateBinding.add(entry.id)
            if (status === 'dead' || fresh.state === 'gone') {
              gateMissing.add('锚点已失效，原结论需重新核对')
            }
          }
          if (authority === 'operator' && !gatePolicySeen.has(entry.id)) {
            gatePolicySeen.add(entry.id)
            gatePolicyBoundary.push(`[${entry.id}] writtenBy=${writtenBy}：这是人工否决记录，不得由自动路径改写`)
          }
          if (!entry.verify || entry.verify === '无' || entry.verify === '自动记录') {
            gateMissing.add('该条目缺少验收口径')
          }
          if (isConflict) {
            gateMissing.add('两条结论矛盾，需人工核实')
          }
          if (entry.status === '已落地' && status === 'alive' && (fresh.state === 'gone' || fresh.state === 'renamed')) {
            gateMissing.add('符号锚点已漂移，需核对代码变更')
          }
          if (approvalEval.state === 'pending') {
            gateMissing.add('该条目未经人工批准（approval=pending）')
          } else if (approvalEval.state === 'stale') {
            gateMissing.add('人工批准的内容已被改动，需重新确认')
          } else if (approvalEval.state === 'rejected') {
            gateMissing.add('该条目已被人工拒绝（approval=rejected）')
          }

          return {
            id: entry.id,
            status: entry.status,
            title: entry.title,
            why: entry.why,
            tradeoff: entry.tradeoff,
            anchor: entry.anchor,
            anchorAlive: status === 'alive',
            anchorStatus: status,
            anchorFreshness: fresh.state,
            ...(fresh.nearestSymbol ? { nearestSymbol: fresh.nearestSymbol } : {}),
            authority,
            authorityInferred: !hasExplicitAuth,
            approval: approvalEval.state,
            approvalInferred: approvalEval.inferred,
            writtenBy,
            freshnessTier: tier,
            conflict: isConflict,
            deliveredInSession,
            commit: entry.commit,
            date: entry.date,
            _isBinding: isBinding,
            _score: scoreEntry(entry, target, mlCtx, root),
          }
        }).sort((a, b) => b._score - a._score)

        // Split into surfaced vs folded.
        // Binding entries (veto records / operator rules) MUST ALWAYS surface regardless
        // of prior delivery or cap pressure (Loom #2027).
        const bindingDrivers = scored.filter((e) => e._isBinding)
        const verdictDrivers = scored.filter((e) =>
          DECAY_IMMUNE_STATUSES.has(e.status) ||
          e.anchorStatus === 'dead' ||
          e.anchorFreshness === 'gone' ||
          e.anchorFreshness === 'renamed' ||
          e.conflict ||
          PENDING.includes(e.status) ||
          (e.status === '已落地' && e.anchorStatus === 'alive')
        )
        const thresholdSurfaced = scored.filter((e) => e._score >= CFG.scoreThreshold)
        // Merge: binding first, then verdict drivers + threshold-passed, deduplicated
        const surfacedIds = new Set()
        const surfaced = []
        for (const e of bindingDrivers) {
          if (!surfacedIds.has(e.id)) {
            surfacedIds.add(e.id)
            surfaced.push(e)
          }
        }
        for (const e of [...verdictDrivers, ...thresholdSurfaced]) {
          if (!surfacedIds.has(e.id) && surfaced.length < CFG.checkMaxEntries) {
            surfacedIds.add(e.id)
            surfaced.push(e)
          }
        }
        // Track non-binding surfaced entries as delivered in this session
        for (const e of surfaced) {
          if (!e._isBinding) stats.deliveredEntryIds.add(e.id)
        }
        stats.recordSearchHits(surfaced.length)
        const foldedCount = scored.length - surfaced.length
        totalReturned += surfaced.length
        totalFolded += foldedCount

        // Clean up internal properties before returning
        const shaped = surfaced.map(({ _score, _isBinding, ...rest }) => rest)

        const landed = scored.filter((entry) => entry.status === '已落地')
        const deadLanded = landed.filter((entry) => entry.anchorStatus === 'dead')
        const rotatedLanded = landed.filter((entry) =>
          entry.anchorStatus === 'alive' && (entry.anchorFreshness === 'gone' || entry.anchorFreshness === 'renamed')
        )
        const liveLanded = landed.filter((entry) =>
          entry.anchorStatus === 'alive' && entry.anchorFreshness !== 'gone' && entry.anchorFreshness !== 'renamed'
        )
        const foreignLanded = landed.filter((entry) => entry.anchorStatus === 'unknown')
        const pendingEntries = scored.filter((entry) => PENDING.includes(entry.status))

        const bySymbol = new Map()
        for (const entry of liveLanded) {
          const symbol = symbolOf(entry.anchor)
          bySymbol.set(symbol, (bySymbol.get(symbol) ?? 0) + 1)
        }
        const repeatedSymbol = [...bySymbol.values()].some((count) => count >= 2) || supersededTargets.length > 0

        let verdict = 'unrecorded'
        if (deadLanded.length > 0) verdict = 'rollback-risk'
        else if (rotatedLanded.length > 0) verdict = 'anchor-rotated'
        else if (repeatedSymbol) verdict = 'repeated-repair'
        else if (liveLanded.length > 0) verdict = 'already-done'
        else if (pendingEntries.length > 0) verdict = 'shelved'
        else if (foreignLanded.length > 0) verdict = 'foreign-anchor'

        verdicts.push({
          path: target,
          verdict,
          entries: shaped,
          ...(foldedCount > 0 ? { folded: foldedCount } : {}),
          ...(supersededTargets.length > 0 ? { superseded: supersededTargets } : {}),
        })
        stats.recordCheckAdvisory(target, verdict, shaped.map((e) => e.id))
        contractsByPath.set(target, contractHits(target))

        // Record a per-target ML event so that subsequent ledger_add on this
        // path always produces a training sample, even when no entries matched.
        if (scored.length === 0) {
          try {
            stats.recentEvents.push({
              tool: 'ledger_check_ml',
              ts: Date.now(),
              entryId: '__unrecorded__',
              target,
              features: [0.3, 0.3, 1.0, 0, 0, 0, 0, 0],  // baseline feature vector
            })
            if (stats.recentEvents.length > 50) stats.recentEvents.shift()
          } catch { /* best-effort */ }
        }
      }

      // v2: Keyword-related entries, also scored and budget-limited
      let related = []
      if (extra.length > 0) {
        const manager = new LedgerManager(root)
        const alreadyShown = new Set(verdicts.flatMap((verdict) => verdict.entries.map((entry) => entry.id)))
        related = manager
          .search({ query: extra, limit: 3 })
          .filter((entry) => !alreadyShown.has(entry.id))
      }

      const risky = verdicts.filter((verdict) =>
        verdict.verdict === 'rollback-risk' ||
        verdict.verdict === 'anchor-rotated' ||
        verdict.verdict === 'repeated-repair'
      ).length

      const missingList = [...gateMissing]
      const evidenceGate = {
        sufficient: missingList.length === 0,
        missing: missingList,
        uncertainty: missingList.length === 0
          ? null
          : `证据不足以直接定论（${missingList.join('；')}），请先核实再下结论，不要凭推测作答。`,
        binding: [...gateBinding],
        policyBoundary: gatePolicyBoundary,
      }

      // v2: Build compact index-line message instead of full dump
      const lines = verdicts.map((verdict) => {
        const label = {
          'rollback-risk': '🔴 【倒车风险】',
          'anchor-rotated': '🟠 【锚点已漂移】',
          'repeated-repair': '🟡 【重复修复】',
          'already-done': '🟢 【已落地】',
          shelved: '⚠️ 【曾决定不做】',
          'foreign-anchor': '⚪ 【外部仓锚点】',
          unrecorded: '⚪ 【无记录/新场景】',
        }[verdict.verdict]

        let res = `${label} \`${verdict.path}\``

        // v2: Use compact index lines instead of full entry dumps
        for (const entry of verdict.entries) {
          const authTag = entry.authority === 'operator' ? ' [🔒人工]' : ''
          const appTag = entry.approval === 'stale' ? ' [🔓批准后内容已改]' : entry.approval === 'rejected' ? ' [⛔已拒绝]' : ''
          const conflictTag = entry.conflict ? ' [⚡冲突]' : ''
          const leadTag = entry.freshnessTier === 'lead' ? ' [⏳线索(>180d)非事实]' : ''
          res += '\n  ' + indexLine(entry) + authTag + appTag + conflictTag + leadTag
          if (entry.anchorStatus === 'alive' && (entry.anchorFreshness === 'gone' || entry.anchorFreshness === 'renamed')) {
            const sym = symbolOf(entry.anchor)
            const hint = entry.nearestSymbol ? `（近似符号：${entry.nearestSymbol}）` : ''
            res += `\n    ↳ 文件在、符号「${sym}」不在${hint}，修复可能已被改掉`
          }
          // Only expand tradeoff/restart-condition for negative-memory entries
          if (DECAY_IMMUNE_STATUSES.has(entry.status) && entry.tradeoff && entry.tradeoff !== '无') {
            const tradeSnip = entry.tradeoff.length > 60 ? entry.tradeoff.slice(0, 58) + '…' : entry.tradeoff
            res += `\n    ↳ 重启条件: ${tradeSnip}`
          }
        }
        if (verdict.folded > 0) {
          res += `\n  …另有 ${verdict.folded} 条低相关记录（用 ledger_search 查看）`
        }
        if (verdict.superseded && verdict.superseded.length > 0) {
          res += `\n  ↳ 另有 ${verdict.superseded.length} 轮已被取代（${verdict.superseded.join('、')}），以本条为准`
        }
        const hits = contractsByPath.get(verdict.path) ?? []
        if (hits.length > 0) {
          const byProgram = new Map()
          for (const hit of hits) {
            if (!byProgram.has(hit.program)) byProgram.set(hit.program, [])
            byProgram.get(hit.program).push(hit.id)
          }
          const [program, ids] = [...byProgram.entries()].sort((a, b) => b[1].length - a[1].length)[0]
          const last = lastRunOf(program)
          const shown = ids.slice(0, 3).join('/') + (ids.length > 3 ? ` 等 ${ids.length} 例` : '')
          res += `\n  🧪 契约 ${shown}（${program}${last ? ` · 上次 ${last.score} 分` : ' · 未跑分'}）`
        }
        const hasRollback = verdict.entries.some((entry) => entry.status === '已回退')
        if (hasRollback) {
          const antibodies = hits.filter((h) => (h.weight ?? 1) >= 5)
          if (antibodies.length > 0) {
            res += `\n  🛡️ 倒车抗体已就位：${antibodies.map((h) => h.id).join('/')}（防倒车权重 5）`
          } else {
            res += `\n  🚨 免疫抗体缺失：该路径有历史回退记录，尚未建立防倒车契约！`
          }
        }
        return res
      })

      if (evidenceGate.policyBoundary.length > 0) {
        lines.push('🔒 **权威边界**: ' + evidenceGate.policyBoundary.slice(0, 2).join('；'))
      }
      if (!evidenceGate.sufficient && evidenceGate.uncertainty) {
        lines.push('⚠️ **证据门**: ' + evidenceGate.uncertainty)
      }

      if (related.length > 0) {
        lines.push('\n🔍 **关键词相关**:')
        for (const entry of related) {
          lines.push('  ' + indexLine(entry))
        }
      }

      const headline =
        risky > 0
          ? `🛡️ **[预检] ⚠️ ${risky} 处倒车/漂移/重复修复风险！**`
          : verdicts.every((verdict) => verdict.verdict === 'unrecorded')
            ? '🛡️ **[预检] 🟢 全新场景，无历史踩坑。**'
            : '🛡️ **[预检] ℹ️ 命中历史记录：**'

      // v2: Budget-truncate the message
      let message = headline + (lines.length > 0 ? '\n' + lines.join('\n') : '')
      if (message.length > CFG.checkMaxChars) {
        message = message.slice(0, CFG.checkMaxChars - 30) + '\n…(已截断，用 ledger_search 查完整记录)'
      }

      // v3: Record effectiveness stats
      const telemetry = {
        totalEntries: entries.length,
        matched: totalMatched,
        returned: totalReturned,
        folded: totalFolded,
        chars: message.length,
      }
      stats.recordCheckResult(verdicts, telemetry)

      // Append compact stats line to message
      if (stats.totalCalls > 1) {
        message += '\n\n' + stats.toCompactSummary()
      }

      // Append ML model status if the model is active
      try {
        const model = modelRegistry.get(root)
        if (model && model.isReady) {
          const summary = model.summary()
          const weightPairs = Object.entries(summary.weights)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')
          message += `\n🤖 ML 模型活跃（${summary.sampleCount} 样本训练，权重：${weightPairs}）`
        }
      } catch {
        // ML status is best-effort
      }

      return {
        ok: true,
        root,
        hasLedger: true,
        risky,
        evidenceGate,
        verdicts,
        _telemetry: telemetry,
        message,
      }
    },
  }
}
