// dsh-memledger — ledger_map tool.
//
// Generates/refreshes the codebase skeleton map (docs/项目结构.md).

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { normalizePath, pathInScope, samePath } from '../anchors.js'
import { updateProjectMapFile } from '../scanner-map.js'
import {
  buildFocusPack,
  buildHealthReport,
  clearFocusScope,
  renderFocusPackMarkdown,
  renderHealthReportMarkdown,
  writeFocusScope,
} from '../module-graph.js'
import { statsRegistry } from '../stats.js'
import { CFG, outlineOfMarkdown } from '../scoring.js'
import { readRoot } from '../workspace-resolver.js'
import { reconcilePending } from '../ledger-manager.js'
import { inspectRuleChain } from '../inject-rules.js'
import { platformNote } from '../path-case.js'

const KEY_ENTRY_FILES = new Set(['package.json', 'pyproject.toml', 'README.md', 'Dockerfile'])

function renderScopedSkeleton(mapData, scope) {
  const matched = (mapData?.files || []).filter((f) => {
    const filePath = normalizePath(f.path)
    return samePath(filePath, scope) ||
      filePath.startsWith(scope + '/') ||
      scope.startsWith(filePath + '/') ||
      pathInScope(filePath, scope)
  })
  const lines = []
  for (const f of matched) {
    if (f.symbols.length > 0) {
      lines.push(`### \`${f.path}\` (${f.lineCount} 行)`)
      for (const s of f.symbols.slice(0, 15)) {
        const scopePrefix = s.scope ? `[${s.scope}] ` : ''
        const docSuffix = s.doc ? ` — *${s.doc}*` : ''
        lines.push(`- ${scopePrefix}\`${s.sig}\`${docSuffix}`)
      }
      if (f.symbols.length > 15) {
        lines.push(`- *... 还有 ${f.symbols.length - 15} 个符号*`)
      }
      lines.push(``)
    } else if (KEY_ENTRY_FILES.has(basename(f.path))) {
      lines.push(`- **\`${f.path}\`**: 关键入口/配置 (${f.lineCount} 行)`)
    }
  }
  return lines.length > 0
    ? lines.join('\n').trimEnd()
    : `（scope="${scope}" 未匹配到骨架条目，可能不是代码文件）`
}

export function mapTool() {
  // v3: Content-hash cache using MD5 for reliable change detection
  // v4: Per-root hash map so multi-workspace scenarios hit cache correctly
  const mapHashByRoot = new Map()

  return {
    name: 'ledger_map',
    description:
      '[只读]生成/刷新骨架地图；scope查局部，view=focus/health看修复卡或体检。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        refresh: { type: 'boolean' },
        scope: { type: 'string' },
        view: { type: 'string', enum: ['skeleton', 'focus', 'health'] },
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
          mapPath: { type: 'string' },
          view: { type: 'string', enum: ['skeleton', 'focus', 'health'] },
          fileCount: { type: 'number' },
          symbolCount: { type: 'number' },
          moduleCount: { type: 'number' },
          edgeCount: { type: 'number' },
          cycleCount: { type: 'number' },
          truncated: { type: 'boolean' },
          cached: { type: 'boolean' },
          budgeted: { type: 'boolean' },
          summary: { type: 'string' },
          result: { type: 'string' },
          pending: {
            type: 'object',
            properties: {
              count: { type: 'number' },
              ids: { type: 'array', items: { type: 'string' } },
              oldestTs: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            },
            additionalProperties: false,
          },
          rules: {
            type: 'object',
            properties: {
              recovery: { type: 'string', enum: ['host', 'fallback', 'repo-mirror', 'none'] },
              hostPresent: { type: 'boolean' },
              fallbackPresent: { type: 'boolean' },
              repoMirrorPresent: { type: 'boolean' },
            },
            additionalProperties: false,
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
      stats.recordCall('ledger_map')
      const pendingInfo = reconcilePending(root)
      const pending = { count: pendingInfo.count, ids: pendingInfo.ids, oldestTs: pendingInfo.oldestTs }
      const chainState = inspectRuleChain(root)
      const rules = {
        recovery: chainState.recovery,
        hostPresent: chainState.hostPresent,
        fallbackPresent: chainState.fallbackPresent,
        repoMirrorPresent: chainState.repoMirrorPresent,
      }
      const pathCase = platformNote()
      stats.recordRuleRecovery(rules.recovery)
      const pendingNote = pending.count > 0
        ? `\n⏳ 待落地写入回执 ${pending.count} 条（${pending.ids.slice(0, 3).join('、')}）——请重新运行 ledger_add 或核查盘上状态。`
        : ''
      const scope = typeof args?.scope === 'string' && args.scope.length > 0 ? normalizePath(args.scope) : null
      const view = args?.view === 'focus' || args?.view === 'health' ? args.view : 'skeleton'

      if (view === 'focus') {
        if (!scope) {
          return {
            ok: false,
            root,
            view: 'focus',
            pending,
            rules,
            message: '❌ view="focus" 需要指定 `scope`（模块名、目录或文件路径）。' + pendingNote,
          }
        }
        if (scope === 'clear' || scope === 'off' || scope === 'none') {
          const cleared = clearFocusScope(root)
          stats.recordMapResult(false)
          return {
            ok: true,
            root,
            view: 'focus',
            cached: false,
            budgeted: false,
            summary: cleared.cleared ? '已清除焦点守卫' : '当前无活跃焦点守卫',
            result: stats.toCompactSummary(),
            pending,
            rules,
            message: (cleared.cleared
              ? '✅ 已关闭当前模块焦点守卫（PostToolUse 将不再提示越界）。'
              : 'ℹ️ 当前没有活跃的模块焦点守卫。') + pendingNote,
          }
        }
        const pack = buildFocusPack(root, scope)
        let focusNote = ''
        if (pack.matchedCount > 0) {
          try {
            const saved = writeFocusScope(root, pack)
            focusNote = `\n> 🎯 已启用软焦点守卫（${saved.ttlHours}h 有效）：改动超出 \`${saved.scope}\` 时 PostToolUse 将温和提醒；用 \`scope="clear"\` 或 \`memledger map --unfocus\` 关闭。`
          } catch {
            // best-effort focus persistence
          }
        }
        const message = renderFocusPackMarkdown(pack) + focusNote
        const m = pack.graphMeta
        stats.recordMapResult(false)
        return {
          ok: true,
          root,
          view: 'focus',
          fileCount: m.fileCount,
          symbolCount: m.symbolCount,
          moduleCount: m.moduleCount,
          edgeCount: m.edgeCount,
          cycleCount: m.cycleCount,
          truncated: m.truncated,
          cached: false,
          budgeted: false,
          summary: `${pack.matchedCount} 文件, 上游 ${pack.upstream.length}, 下游 ${pack.downstream.length}`,
          result: stats.toCompactSummary(),
          pending,
          rules,
          message: message + pendingNote,
        }
      }

      if (view === 'health') {
        const report = buildHealthReport(root)
        const message = renderHealthReportMarkdown(report)
        const s = report.summary
        stats.recordMapResult(false)
        return {
          ok: true,
          root,
          view: 'health',
          fileCount: s.fileCount,
          symbolCount: s.symbolCount,
          moduleCount: s.moduleCount,
          edgeCount: s.edgeCount,
          cycleCount: s.fileCycleCount,
          truncated: s.truncated,
          cached: false,
          budgeted: false,
          summary: `${s.moduleCount} 模块, ${s.edgeCount} 边, 环 ${s.fileCycleCount}/${s.moduleCycleCount}, 裸奔底座 ${s.bareBaseCount}`,
          result: stats.toCompactSummary(),
          pending,
          rules,
          message: message + pendingNote,
        }
      }

      const result = updateProjectMapFile(root, {})

      if (!result.ok) {
        stats.recordMapResult(false)
        return {
          ok: false,
          root,
          view: 'skeleton',
          fileCount: result.fileCount,
          symbolCount: result.symbolCount,
          truncated: Boolean(result.truncated),
          pending,
          rules,
          message: `❌ 生成代码骨架地图失败: ${result.error}` + pendingNote,
        }
      }

      const mapPath = result.path
      const fullMarkdown = result.markdown
      const truncated = Boolean(result.truncated)
      const truncNote = truncated
        ? `\n> ⚠️ 扫描已触发上限（${result.truncatedReason}，仅覆盖 ${result.fileCount} 文件），可用 \`scope=\` 聚焦具体目录。`
        : ''

      // v4: Per-root content hash for reliable change detection across workspaces
      const contentHash = createHash('md5').update(fullMarkdown).digest('hex')
      if (!scope && contentHash === mapHashByRoot.get(root)) {
        stats.recordMapResult(true)
        return {
          ok: true,
          root,
          mapPath,
          view: 'skeleton',
          fileCount: result.fileCount,
          symbolCount: result.symbolCount,
          truncated,
          cached: true,
          summary: `${result.fileCount} 模块, ${result.symbolCount} 符号`,
          result: stats.toCompactSummary(),
          pending,
          rules,
          pathCase,
          message: `🗺️ 项目结构未变化（${result.fileCount} 模块, ${result.symbolCount} 符号）。无需重复查看。` + truncNote + pendingNote,
        }
      }
      mapHashByRoot.set(root, contentHash)
      stats.recordMapResult(false)

      // v5: Structural scope filtering (no fragile Markdown line slicing)
      let outputMarkdown = fullMarkdown
      if (scope) {
        outputMarkdown = renderScopedSkeleton(result.mapData, scope)
      }

      const summary = `${result.fileCount} 模块, ${result.symbolCount} 符号`
      const headline = scope
        ? `🗺️ **[局部骨架]** scope=\`${scope}\` | ${summary}`
        : `🗺️ **[项目骨架地图]** ${summary} | \`${mapPath}\``

      // Budget: the full map is on disk either way; the message is the part
      // that eats context. Over budget, send the file-level outline instead and
      // point at `scope=` for signatures.
      let message = headline + truncNote + '\n\n' + outputMarkdown
      let budgeted = false
      if (!scope && outputMarkdown.length > CFG.mapMaxChars) {
        budgeted = true
        message =
          `${headline}${truncNote}\n\n${outlineOfMarkdown(outputMarkdown, CFG.mapMaxChars - 500)}` +
          `\n\n> 📦 完整骨架 ${outputMarkdown.length} 字符已折叠为文件清单（${result.fileCount} 个文件 / ${result.symbolCount} 个符号）。` +
          `用 \`scope=<目录或文件>\` 取局部符号，或直接读 \`${mapPath}\`。`
      }

      return {
        ok: true,
        root,
        mapPath,
        view: 'skeleton',
        fileCount: result.fileCount,
        symbolCount: result.symbolCount,
        truncated,
        cached: false,
        budgeted,
        summary,
        result: stats.toCompactSummary(),
        pending,
        rules,
        message: message + pendingNote,
      }
    },
  }
}
