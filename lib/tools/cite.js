// dsh-memledger — ledger_cite read-only citation resolution tool (12-13 #3).
//
// Resolves in-session citation tags (`L1`, `L2`, ...) back to ledger entry IDs
// strictly from the session `citeRegistry` without reading the ledger on disk
// or inflating `recordSearchHits`.

import { citeRegistry } from '../citation.js'
import { statsRegistry } from '../stats.js'
import { readRoot } from '../workspace-resolver.js'

export function citeTool() {
  return {
    name: 'ledger_cite',
    description: '[只读]按会话内引用标记(L1/L2)回收实际采纳的台账条目ID。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '仓根目录。' },
        tags: { type: 'array', items: { type: 'string' }, description: '引用的L1/L2标记列表。' },
      },
      required: ['tags'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          cited: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                tag: { type: 'string' },
                entryId: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          uncited: { type: 'array', items: { type: 'string' } },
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
      const { cited, uncited } = citeRegistry.resolve(root, args?.tags ?? [])
      if (cited.length > 0) {
        stats.recordCited(cited.length, cited.map((c) => c.entryId))
      }
      const parts = []
      if (cited.length > 0) {
        parts.push(`已回收 ${cited.length} 条引用：${cited.map((c) => `${c.tag}→${c.entryId}`).join('、')}`)
      } else {
        parts.push('未命中任何已分发引用标记。')
      }
      if (uncited.length > 0) {
        parts.push(`未登记标记：${uncited.join('、')}`)
      }
      return {
        ok: true,
        root,
        cited: cited.map(({ tag, entryId, title, status }) => ({ tag, entryId, title, status })),
        uncited,
        message: parts.join(' '),
      }
    },
  }
}
