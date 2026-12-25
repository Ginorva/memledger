// dsh-memledger — ledger_verify tool.
//
// Anchor health check: validates that landed entries still have their code.

import { LedgerManager } from '../ledger-manager.js'
import { statsRegistry } from '../stats.js'
import { suiteHealth, coverageMap } from '../suite.js'
import { liveEntries } from '../supersede.js'
import { readRoot, readEntries } from '../workspace-resolver.js'
import { scanEntries } from '../secret-scan.js'
import { auditCoverage } from '../rule-coverage.js'
import { readChainRecords, verifyChain } from '../ledger-chain.js'
import { evaluateApproval } from '../approval.js'
import { citeRegistry } from '../citation.js'
import { runPatrol, runProbesOnPending } from '../patrol.js'
import { readMachineVerified } from '../machine-verify.js'
import { recordAdversarialVerdict, reviewPendingEntries } from '../review.js'
import { computeAutoEval } from '../eval-loop.js'
import { readWorkspaceSecurityConfig } from '../vault.js'

export function verifyTool() {
  return {
    name: 'ledger_verify',
    description:
      '[只读]锚点/凭据/链重放与引用体检，防倒车与暗改。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        action: { type: 'string', enum: ['anchors', 'secrets', 'replay', 'cite', 'patrol', 'probe', 'review', 'eval'] },
        limit: { type: 'number' },
        legacyCutoff: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        apply: { type: 'boolean' },
        entryId: { type: 'string' },
        subagent: { type: 'boolean' },
        verdict: { type: 'string', enum: ['pass', 'challenged', 'needs-evidence'] },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          readonly: { type: 'boolean' },
          root: { type: 'string' },
          checked: { type: 'number' },
          scanned: { type: 'number' },
          scannedFields: { type: 'number' },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                entryId: { type: 'string' },
                field: { type: 'string' },
                category: { type: 'string' },
                line: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          truncated: { type: 'boolean' },
          squeezedOut: { type: 'number' },
          findingsLimit: { type: 'number' },
          missing: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          unverifiable: { type: 'array', items: { type: 'string' } },
          superseded: { type: 'array', items: { type: 'string' } },
          suiteIssues: { type: 'array', items: { type: 'string' } },
          contractDebts: { type: 'array', items: { type: 'string' } },
          regressionDebts: { type: 'array', items: { type: 'string' } },
          contractTierGaps: { type: 'array', items: { type: 'string' } },
          coverageAudit: { type: 'object' },
          chainIntegrity: { type: 'object' },
          affectedGroup: { type: 'array', items: { type: 'string' } },
          replayIssues: { type: 'array', items: { type: 'string' } },
          cited: { type: 'array', items: { type: 'object' } },
          uncited: { type: 'array', items: { type: 'string' } },
          patrolSummary: { type: 'object' },
          probeResults: { type: 'array', items: { type: 'object' } },
          reviewSummary: { type: 'object' },
          evalSummary: { type: 'object' },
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
      stats.recordCall('ledger_verify')
      const action = typeof args?.action === 'string' ? args.action.trim() : 'anchors'

      if (action === 'secrets') {
        const entries = readEntries(root)
        const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 50
        const secCfg = readWorkspaceSecurityConfig(root)
        const includePrivateNet = secCfg.redactPrivateNet === true || (Array.isArray(args?.tags) && args.tags.includes('private-net'))
        const scan = scanEntries(entries, { limit, includePrivateNet })
        for (const f of scan.findings) {
          stats.recordSecretFinding(f.category, 1)
        }
        const summaryLines = scan.findings.length === 0
          ? `🔐 只读凭据回扫完成：扫描 ${scan.scanned} 条条目（${scan.scannedFields} 个字段），未发现疑似凭据。`
          : `🔐 只读凭据回扫发现 ${scan.totalMatches} 处疑似凭据（展示 ${scan.findings.length} 处` +
            (scan.truncated ? `，因上限截断挤掉 ${scan.squeezedOut} 处` : '') +
            `；仅报 ID/字段/类别/行号，不回显原文）：\n` +
            scan.findings.map((f) => `  - ${f.entryId}.${f.field} [${f.category}] (L${f.line})`).join('\n')
        return {
          ok: true,
          readonly: true,
          root,
          scanned: scan.scanned,
          scannedFields: scan.scannedFields,
          findings: scan.findings,
          truncated: scan.truncated,
          squeezedOut: scan.squeezedOut,
          findingsLimit: scan.findingsLimit,
          message: summaryLines,
        }
      }
      if (action === 'cite') {
        const { cited, uncited } = citeRegistry.resolve(root, args?.tags ?? [])
        if (cited.length > 0) stats.recordCited(cited.length, cited.map((c) => c.entryId))
        return {
          ok: true,
          readonly: true,
          root,
          cited: cited.map(({ tag, entryId, title, status }) => ({ tag, entryId, title, status })),
          uncited,
          message: cited.length > 0
            ? `已回收 ${cited.length} 条引用：${cited.map((c) => `${c.tag}→${c.entryId}`).join('、')}`
            : '未命中任何已分发引用标记。',
        }
      }
      if (action === 'patrol') {
        const doApply = args?.apply === true
        const patrol = await runPatrol(root, {
          applyDrafts: doApply,
          applyAliases: doApply,
          runProbes: doApply,
        })
        return {
          ok: patrol.ok,
          readonly: !doApply,
          root,
          checked: patrol.summary.primaryEntries,
          patrolSummary: {
            ...patrol.summary,
            antibodyDrafts: patrol.antibodyDrafts,
            anchorAliasCandidates: patrol.anchorAliasCandidates,
            diagnostics: patrol.diagnostics,
          },
          probeResults: patrol.probeResults,
          message: patrol.message,
        }
      }
      if (action === 'probe') {
        const probeResults = await runProbesOnPending(root, {
          maxProbes: Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 10,
        })
        const passed = probeResults.filter((r) => r.ok).length
        const failed = probeResults.filter((r) => !r.ok && !r.skipped).length
        return {
          ok: failed === 0,
          readonly: false,
          root,
          checked: probeResults.length,
          probeResults,
          message: probeResults.length === 0
            ? '🔬 没有待核验的可执行探针（待验证/pending 条目均无安全探针或已验签）。'
            : `🔬 机器探针复核完成：${passed}/${probeResults.length} 通过${failed > 0 ? `（${failed} 条失败）` : ''}。`,
        }
      }
      if (action === 'review') {
        const entryId = typeof args?.entryId === 'string' ? args.entryId.trim() : ''
        if (entryId && typeof args?.verdict === 'string' && args.verdict) {
          const rec = recordAdversarialVerdict(root, entryId, {
            verdict: args.verdict,
            challenges: Array.isArray(args?.tags) ? args.tags : [],
            reviewer: 'subagent:dsh',
            checks: { subagent: true, readonly: true, runner: 'dsh' },
          })
          return {
            ok: rec.ok,
            readonly: false,
            root,
            checked: rec.ok ? 1 : 0,
            reviewSummary: rec,
            message: rec.ok
              ? `⚖️ 已登记独立子代理对抗复核结果：${entryId} → ${rec.verdict}（score=${rec.score}）`
              : rec.message,
          }
        }
        const useSubagent = typeof args?.subagent === 'boolean'
          ? args.subagent
          : (args?.apply === true ? true : undefined)
        const rev = await reviewPendingEntries(root, {
          entryId: entryId || undefined,
          ...(typeof useSubagent === 'boolean' ? { subagent: useSubagent } : {}),
          ...(Number.isFinite(args?.limit) && args.limit > 0 ? { limit: Math.floor(args.limit) } : {}),
          ...(Array.isArray(args?.tags) && args.tags.includes('all') ? { all: true } : {}),
          exec,
        })
        let reviewMessage = rev.message
        if (Array.isArray(rev.pendingReviewPackets) && rev.pendingReviewPackets.length > 0) {
          const packetHints = rev.pendingReviewPackets.slice(0, 3).map((pkt) => {
            const reasons = pkt.risk?.riskReasons?.join(',') || 'high-risk'
            const snippet = String(pkt.subagentPrompt || '').slice(0, 600)
            return `\n--- 待宿主 subagent 复核 ${pkt.entryId} (${reasons}) ---\n${snippet}`
          })
          reviewMessage += '\n' + packetHints.join('\n')
        }
        return {
          ok: rev.ok,
          readonly: false,
          root,
          checked: rev.reviewed,
          reviewSummary: {
            policy: rev.policy,
            reviewed: rev.reviewed,
            passed: rev.passed,
            challenged: rev.challenged,
            needsEvidence: rev.needsEvidence,
            skippedCovered: rev.skippedCovered,
            skippedLowRisk: rev.skippedLowRisk,
            subagentDispatched: rev.subagentDispatched,
            subagentSucceeded: rev.subagentSucceeded,
            pendingReviewPackets: rev.pendingReviewPackets,
            results: rev.results,
          },
          message: reviewMessage,
        }
      }
      if (action === 'eval') {
        const ev = computeAutoEval(root)
        return {
          ok: ev.ok,
          readonly: true,
          root,
          checked: ev.verificationCoverage.liveEntries,
          evalSummary: {
            outcomes: ev.outcomes,
            verificationCoverage: ev.verificationCoverage,
            adversarialReview: ev.adversarialReview,
            shadowComparison: ev.shadowComparison,
            timr: ev.timr,
            mlModel: ev.mlModel,
          },
          message: ev.message,
        }
      }
      if (action === 'replay') {
        const manager = new LedgerManager(root)
        const primary = manager.readPrimaryEntries()
        const chainRows = readChainRecords(root)
        const chain = verifyChain(primary, chainRows)
        const covMap = coverageMap(root, primary)
        const mvMap = readMachineVerified(root)
        const replayIssues = []
        for (const e of primary) {
          const mvRec = mvMap.get(e.id)
          const app = evaluateApproval(e, { machineVerified: mvRec })
          const cov = covMap.get(e.id)
          if (app.state === 'stale' && (e.contract === 'guaranteed' || mvRec)) {
            replayIssues.push(`${e.id}: ${mvRec ? '机器验签' : '人工批准'}后条目内容被改动（${app.state}）`)
          } else if (e.contract === 'guaranteed' && e.status === '已落地') {
            if (app.state === 'rejected') {
              replayIssues.push(`${e.id}: guaranteed 条目批准状态异常（${app.state}）`)
            } else if (cov && cov.covered && !cov.passed) {
              replayIssues.push(`${e.id}: guaranteed 条目关联契约用例未通过`)
            }
          }
        }
        const ok = chain.ok && replayIssues.length === 0
        const legacyNote = chain.legacyPrefixCount > 0
          ? `（含链前存量 ${chain.legacyPrefixCount} 条 + 链式校验 ${chain.chainedCount} 条）`
          : ''
        const msg = ok
          ? `🔗 组级完整性重放通过（${primary.length} 条${legacyNote}，chainHead=${(chain.head || '').slice(0, 12) || 'empty'}）。`
          : `🚨 完整性重放失败：${!chain.ok ? `${chain.brokenReason}（断链位置 #${chain.brokenAt}，受影响组：${chain.affectedGroup.join('、')}）` : ''}${replayIssues.length > 0 ? ' ' + replayIssues.join('；') : ''}`
        return {
          ok,
          readonly: true,
          root,
          checked: primary.length,
          chainIntegrity: chain,
          affectedGroup: chain.affectedGroup,
          replayIssues,
          message: msg.trim(),
        }
      }
      const legacyCutoff = typeof args?.legacyCutoff === 'string' ? args.legacyCutoff : undefined
      const manager = new LedgerManager(root)
      const outcome = manager.verify()
      const unknown = outcome.unknown ?? []
      const warns = outcome.warns ?? []
      const superseded = outcome.superseded ?? []
      const entries = readEntries(root)
      const health = suiteHealth(root, entries)
      const coverageAudit = legacyCutoff ? auditCoverage(entries, { legacyCutoff }) : null
      if (coverageAudit && !coverageAudit.ok) {
        stats.recordRuleCoverageGap(coverageAudit.errors.length)
      }
      const contractTierGaps = liveEntries(entries)
        .filter((e) => e.status === '已落地' && !e.contract)
        .map((e) => e.id)
      stats.recordVerifyResult(outcome.fails.length)
      const parts = []
      if (outcome.ok) parts.push(`锚点体检通过：${outcome.oks.length} 处已落地锚点文件齐全。`)
      else parts.push(`发现 ${outcome.fails.length} 处锚点缺失：` + outcome.fails.join('；'))
      if (superseded.length > 0) parts.push(`${superseded.length} 条已被取代，不核验（由取代它的那条负责）。`)
      if (unknown.length > 0) parts.push(`${unknown.length} 处锚点指向其它仓库，本仓无法核验（不计为倒车）。`)
      if (warns.length > 0) {
        const shown = warns.slice(0, 4).join('；') + (warns.length > 4 ? `；…另 ${warns.length - 4} 条` : '')
        parts.push(`⚠️ ${warns.length} 处提醒：${shown}`)
      }
      if (contractTierGaps.length > 0) {
        parts.push(`🏷️ 契约未定档 ${contractTierGaps.length} 条（下次改动请补 contract 分档）。`)
      }
      if (health.suites > 0) {
        parts.push(`🧪 契约套件 ${health.suites} 个 / ${health.cases} 例。`)
        if (health.issues.length > 0) {
          const shown = health.issues.slice(0, 3).join('；') + (health.issues.length > 3 ? `；…另 ${health.issues.length - 3} 条` : '')
          parts.push(`⚠️ 套件问题 ${health.issues.length} 条：${shown}`)
        }
        if (health.debts.length > 0) {
          parts.push(`📋 契约欠账 ${health.debts.length} 条（已落地但无用例）：${health.debts.slice(0, 5).map((debt) => debt.id).join('、')}`)
        }
        if (health.regressionDebts && health.regressionDebts.length > 0) {
          parts.push(`🚨 免疫抗体缺失 ${health.regressionDebts.length} 条（已回退但无防倒车契约）：${health.regressionDebts.slice(0, 5).map((debt) => debt.id).join('、')}`)
        }
      }
      return {
        ok: outcome.ok,
        root,
        checked: outcome.oks.length + outcome.fails.length,
        missing: outcome.fails,
        warnings: warns,
        unverifiable: unknown,
        superseded,
        suiteIssues: health.issues,
        contractDebts: health.debts.map((debt) => debt.id),
        regressionDebts: (health.regressionDebts ?? []).map((debt) => debt.id),
        contractTierGaps,
        ...(coverageAudit ? { coverageAudit } : {}),
        message: parts.join(' '),
      }
    },
  }
}
