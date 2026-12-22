// dsh-memledger — ledger_map tool.
//
// Generates/refreshes the codebase skeleton map (docs/项目结构.md).

import { createHash } from 'node:crypto'
import { normalizePath, samePath } from '../anchors.js'
import { updateProjectMapFile } from '../scanner-map.js'
import { statsRegistry } from '../stats.js'
import { CFG, outlineOfMarkdown } from '../scoring.js'
import { readRoot } from '../workspace-resolver.js'
import { reconcilePending } from '../ledger-manager.js'
import { inspectRuleChain } from '../inject-rules.js'
import { platformNote } from '../path-case.js'

export function mapTool() {
  // v3: Content-hash cache using MD5 for reliable change detection
  // v4: Per-root hash map so multi-workspace scenarios hit cache correctly
  const mapHashByRoot = new Map()

  return {
    name: 'ledger_map',
    description:
      '[只读]生成/刷新骨架地图(docs/项目结构.md)；scope查局部。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        refresh: { type: 'boolean' },
        scope: { type: 'string' },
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
          fileCount: { type: 'number' },
          symbolCount: { type: 'number' },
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
      const result = updateProjectMapFile(root, {})

      if (!result.ok) {
        stats.recordMapResult(false)
        return {
          ok: false,
          root,
          fileCount: result.fileCount,
          symbolCount: result.symbolCount,
          pending,
          rules,
          message: `❌ 生成代码骨架地图失败: ${result.error}` + pendingNote,
        }
      }

      const mapPath = result.path
      const fullMarkdown = result.markdown

      // v4: Per-root content hash for reliable change detection across workspaces
      const contentHash = createHash('md5').update(fullMarkdown).digest('hex')
      if (!scope && contentHash === mapHashByRoot.get(root)) {
        stats.recordMapResult(true)
        return {
          ok: true,
          root,
          mapPath,
          fileCount: result.fileCount,
          symbolCount: result.symbolCount,
          cached: true,
          summary: `${result.fileCount} 模块, ${result.symbolCount} 符号`,
          result: stats.toCompactSummary(),
          pending,
          rules,
          pathCase,
          message: `🗺️ 项目结构未变化（${result.fileCount} 模块, ${result.symbolCount} 符号）。无需重复查看。` + pendingNote,
        }
      }
      mapHashByRoot.set(root, contentHash)
      stats.recordMapResult(false)

      // v2: If scope is specified, filter to only relevant files
      let outputMarkdown = fullMarkdown
      if (scope) {
        const lines = fullMarkdown.split('\n')
        const filtered = []
        let inRelevantSection = false
        let headerCount = 0
        for (const line of lines) {
          // Keep the document header
          if (headerCount < 8) { filtered.push(line); headerCount++; continue }

          if (line.startsWith('### `')) {
            const pathMatch = line.match(/^### `([^`]+)`/)
            if (pathMatch) {
              const filePath = normalizePath(pathMatch[1])
              inRelevantSection = samePath(filePath, scope) ||
                filePath.startsWith(scope + '/') || scope.startsWith(filePath + '/')
            } else {
              inRelevantSection = false
            }
          }
          if (line.startsWith('- **`') && line.includes('`**:')) {
            const pathMatch = line.match(/`([^`]+)`/)
            if (pathMatch) {
              const filePath = normalizePath(pathMatch[1])
              inRelevantSection = samePath(filePath, scope)
            }
          }

          if (inRelevantSection) filtered.push(line)
        }
        outputMarkdown = filtered.length > headerCount
          ? filtered.join('\n')
          : `（scope="${scope}" 未匹配到骨架条目，可能不是代码文件）`
      }

      const summary = `${result.fileCount} 模块, ${result.symbolCount} 符号`
      const headline = scope
        ? `🗺️ **[局部骨架]** scope=\`${scope}\` | ${summary}`
        : `🗺️ **[项目骨架地图]** ${summary} | \`${mapPath}\``

      // Budget: the full map is on disk either way; the message is the part
      // that eats context. Over budget, send the file-level outline instead and
      // point at `scope=` for signatures.
      let message = headline + '\n\n' + outputMarkdown
      let budgeted = false
      if (!scope && outputMarkdown.length > CFG.mapMaxChars) {
        budgeted = true
        message =
          `${headline}\n\n${outlineOfMarkdown(outputMarkdown, CFG.mapMaxChars - 500)}` +
          `\n\n> 📦 完整骨架 ${outputMarkdown.length} 字符已折叠为文件清单（${result.fileCount} 个文件 / ${result.symbolCount} 个符号）。` +
          `用 \`scope=<目录或文件>\` 取局部符号，或直接读 \`${mapPath}\`。`
      }

      return {
        ok: true,
        root,
        mapPath,
        fileCount: result.fileCount,
        symbolCount: result.symbolCount,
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
