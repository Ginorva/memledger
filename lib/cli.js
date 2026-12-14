// cli.js — Cross-platform CLI for MemLedger (DSH / Claude Code / Codex / Cursor / Windsurf / Cline / OpenCode / Gemini CLI).
//
// Commands:
//   memledger init     [--target claude,codex,...|all] [--scope project|user] [--mode core|full|readonly] [--root <dir>]
//   memledger mcp      [--root <dir>] [--mode core|full|readonly] [--platform mcp|claude|codex|cursor|windsurf|cline|opencode|gemini]
//   memledger hook     [--platform claude] [--root <dir>]
//   memledger check    --paths a.js,b.js [--query <q>] [--root <dir>]
//   memledger map      [--scope <dir>] [--root <dir>]
//   memledger search   [--query <q>] [--status <s>] [--detail] [--all] [--root <dir>]
//   memledger add      --title ... --type ... --status ... --anchor ... --why ... --keywords k1,k2 [--operator]
//   memledger verify   [--root <dir>]
//   memledger doctor   [--root <dir>]

import { resolve } from 'node:path'
import { buildToolSpecs } from './agent-tools.js'
import { createMcpServer, parseMcpArgs } from './mcp-server.js'
import { handleHookPayload } from './hook-handler.js'
import {
  configureClaude,
  configureCodex,
  configureCursor,
  configureWindsurf,
  configureCline,
  configureOpenCode,
  configureGemini,
  inspectPlatformStatus,
} from './platform-adapters.js'
import { statsRegistry } from './stats.js'
import { modelRegistry } from './ml-model.js'
import { setEntryApproval } from './approval.js'
import { redactEntryFields } from './redact.js'
import { inspectRuleChain } from './inject-rules.js'

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'detail',
  'all',
  'operator',
  'force',
  'dry-run',
  'dryRun',
  'portable',
  'npx',
  'read-only',
  'readonly',
  'secrets',
])

export function parseCliArgs(argv = []) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    if (token === '-h' || token === '--help') {
      flags.help = true
      continue
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx !== -1) {
      const k = token.slice(2, eqIdx)
      const v = token.slice(eqIdx + 1)
      flags[k] = v
      continue
    }
    const key = token.replace(/^--?/, '')
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('-')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags }
}

function splitCsv(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  if (typeof value !== 'string') return []
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

function printResult(result, asJson, stdout) {
  if (asJson) {
    stdout(JSON.stringify(result, null, 2) + '\n')
    return
  }
  if (typeof result?.message === 'string') {
    stdout(result.message + '\n')
    return
  }
  stdout(JSON.stringify(result, null, 2) + '\n')
}

function helpText() {
  return [
    'MemLedger CLI — 空间有地图，时间有台账（支持 DSH / Claude Code / Codex / Cursor / Windsurf / Cline / OpenCode / Gemini CLI）',
    '',
    '用法:',
    '  memledger init   [--target claude,codex,cursor,windsurf,cline,opencode,gemini|all] [--scope project|user] [--mode core|full|readonly] [--root <dir>] [--portable] [--npx] [--dry-run]',
    '  memledger mcp    [--root <dir>] [--mode core|full|readonly] [--platform mcp|claude|codex|cursor|windsurf|cline|opencode|gemini]',
    '  memledger hook   [--platform claude] [--root <dir>]',
    '  memledger check  --paths <a.js,b.js> [--query <text>] [--root <dir>] [--json]',
    '  memledger map    [--scope <path>] [--root <dir>] [--json]',
    '  memledger search [--query <text>] [--status <status>] [--detail] [--all] [--root <dir>] [--json]',
    '  memledger add      --title <t> --type <tp> --status <st> --anchor <a> --why <w> --keywords <k1,k2> [--operator] [--signals s1,s2] [--root <dir>] [--json]',
    '  memledger approve  <CL-id> [--operator-id <name>] [--root <dir>] [--json]',
    '  memledger reject   <CL-id> [--operator-id <name>] [--root <dir>] [--json]',
    '  memledger verify   [--root <dir>] [--json]',
    '  memledger doctor   [--root <dir>] [--json]',
  ].join('\n')
}

async function readStdinText(stdin) {
  return await new Promise((resolveStdin) => {
    const chunks = []
    stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf-8')))
    stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf-8')))
    stdin.on('error', () => resolveStdin(''))
  })
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s))
  const stderr = io.stderr ?? ((s) => process.stderr.write(s))
  const stdin = io.stdin ?? process.stdin

  const { command, positionals, flags } = parseCliArgs(argv)
  const asJson = flags.json === true || flags.json === 'true'
  const rootArg = typeof flags.root === 'string' && flags.root ? resolve(flags.root) : undefined

  if (flags.help || command === 'help') {
    stdout(helpText() + '\n')
    return 0
  }

  if (command === 'mcp') {
    const server = createMcpServer(parseMcpArgs(argv.slice(1)))
    server.attachStdio(stdin, { write: stdout })
    return null // keeps process alive on stdio
  }

  if (command === 'hook') {
    const raw = (await readStdinText(stdin)).trim()
    if (!raw) return 0
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      return 0
    }
    const res = handleHookPayload(payload, { root: rootArg })
    try { statsRegistry.dispose() } catch { /* best-effort */ }
    if (res.pushed && res.output) {
      stdout(JSON.stringify(res.output) + '\n')
    }
    return 0
  }

  try {
    if (command === 'init') {
      const rawTarget = String(flags.target ?? 'claude,codex').toLowerCase()
      const scope = flags.scope === 'user' ? 'user' : 'project'
      const mode = typeof flags.mode === 'string' ? flags.mode : 'core'
      const portable = flags.portable === true || flags.portable === 'true'
      const useNpx = flags.npx === true || flags.npx === 'true'
      const dryRun = flags['dry-run'] === true || flags.dryRun === true
      const root = rootArg ?? process.cwd()

      const EVERY_TARGETS = ['claude', 'codex', 'cursor', 'windsurf', 'cline', 'opencode', 'gemini']
      const targetList = (rawTarget === 'all' || rawTarget === 'every' || rawTarget === 'full-platforms')
        ? EVERY_TARGETS
        : splitCsv(rawTarget)

      const results = []
      const unknownTargets = []
      for (const t of targetList) {
        if (t === 'claude') {
          results.push(configureClaude({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['claude-mcp'] === 'string' ? flags['claude-mcp'] : undefined,
            settingsPath: typeof flags['claude-settings'] === 'string' ? flags['claude-settings'] : undefined,
            claudeMdPath: typeof flags['claude-md'] === 'string' ? flags['claude-md'] : undefined,
          }))
        } else if (t === 'codex') {
          results.push(configureCodex({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            codexConfigPath: typeof flags['codex-config'] === 'string' ? flags['codex-config'] : undefined,
            agentsMdPath: typeof flags['agents-md'] === 'string' ? flags['agents-md'] : undefined,
          }))
        } else if (t === 'cursor') {
          results.push(configureCursor({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['cursor-mcp'] === 'string' ? flags['cursor-mcp'] : undefined,
            rulesPath: typeof flags['cursor-rules'] === 'string' ? flags['cursor-rules'] : undefined,
          }))
        } else if (t === 'windsurf') {
          results.push(configureWindsurf({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['windsurf-mcp'] === 'string' ? flags['windsurf-mcp'] : undefined,
            rulesPath: typeof flags['windsurf-rules'] === 'string' ? flags['windsurf-rules'] : undefined,
          }))
        } else if (t === 'cline') {
          results.push(configureCline({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['cline-mcp'] === 'string' ? flags['cline-mcp'] : undefined,
            rulesPath: typeof flags['cline-rules'] === 'string' ? flags['cline-rules'] : undefined,
          }))
        } else if (t === 'opencode') {
          results.push(configureOpenCode({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['opencode-config'] === 'string' ? flags['opencode-config'] : undefined,
            agentsMdPath: typeof flags['agents-md'] === 'string' ? flags['agents-md'] : undefined,
          }))
        } else if (t === 'gemini') {
          results.push(configureGemini({
            root,
            scope,
            mode,
            portable,
            useNpx,
            dryRun,
            mcpConfigPath: typeof flags['gemini-settings'] === 'string' ? flags['gemini-settings'] : undefined,
            rulesPath: typeof flags['gemini-md'] === 'string' ? flags['gemini-md'] : undefined,
          }))
        } else {
          unknownTargets.push(t)
        }
      }
      if (unknownTargets.length > 0 || results.length === 0) {
        stderr(`未知 target: ${unknownTargets.join(',') || rawTarget}（可选 claude / codex / cursor / windsurf / cline / opencode / gemini / all / every）\n`)
        return 1
      }
      if (asJson) {
        stdout(JSON.stringify({ ok: true, root, scope, mode, dryRun, results }, null, 2) + '\n')
      } else {
        const lines = [`MemLedger 跨平台初始化完成（root=${root} | scope=${scope} | mode=${mode}${dryRun ? ' | dry-run' : ''}）：`]
        for (const r of results) {
          lines.push(`- [${r.platform}]`)
          for (const [k, v] of Object.entries(r.files)) {
            lines.push(`  • ${k}: ${v}`)
          }
        }
        stdout(lines.join('\n') + '\n')
      }
      return 0
    }

    if (command === 'doctor') {
      const status = inspectPlatformStatus({ root: rootArg ?? process.cwd() })
      if (asJson) {
        const rulesChain = inspectRuleChain(status.root)
        stdout(JSON.stringify({ ...status, rulesChain }, null, 2) + '\n')
      } else {
        const rulesChain = inspectRuleChain(status.root)
        const mark = (b) => (b ? '✅' : '⚪')
        stdout([
          `MemLedger 跨平台状态体检 (${status.root})`,
          `  工作区:      台账=${mark(status.workspace.hasLedger)}  骨架图=${mark(status.workspace.hasMap)}  多仓配置=${mark(status.workspace.hasConfig)}`,
          `  规则链恢复:  状态=${rulesChain.recovery}  宿主=${mark(rulesChain.hostPresent)}  备路=${mark(rulesChain.fallbackPresent)}  仓内镜像=${mark(rulesChain.repoMirrorPresent)}`,
          `  Claude Code: 项目MCP=${mark(status.claude.projectMcp)}  用户MCP=${mark(status.claude.userMcp)}  项目Hook=${mark(status.claude.projectHook)}  用户Hook=${mark(status.claude.userHook)}  CLAUDE.md=${mark(status.claude.projectRules)}`,
          `  Codex:       项目MCP=${mark(status.codex.projectMcp)}  用户MCP=${mark(status.codex.userMcp)}  AGENTS.md=${mark(status.codex.projectRules)}`,
          `  Cursor:      项目MCP=${mark(status.cursor.projectMcp)}  用户MCP=${mark(status.cursor.userMcp)}  rules(.mdc)=${mark(status.cursor.projectRules)}`,
          `  Windsurf:    项目MCP=${mark(status.windsurf.projectMcp)}  用户MCP=${mark(status.windsurf.userMcp)}  rules=${mark(status.windsurf.projectRules)}`,
          `  Cline:       项目MCP=${mark(status.cline.projectMcp)}  clinerules=${mark(status.cline.projectRules)}`,
          `  OpenCode:    项目MCP=${mark(status.opencode.projectMcp)}  用户MCP=${mark(status.opencode.userMcp)}  AGENTS.md=${mark(status.opencode.projectRules)}`,
          `  Gemini CLI:  项目MCP=${mark(status.gemini.projectMcp)}  用户MCP=${mark(status.gemini.userMcp)}  GEMINI.md=${mark(status.gemini.projectRules)}`,
        ].join('\n') + '\n')
      }
      return 0
    }

    const specs = buildToolSpecs({ mode: 'full' })
    const byName = new Map(specs.map((s) => [s.name, s]))

    const approveTarget = command === 'approve'
      ? (positionals[0] || (typeof flags.approve === 'string' ? flags.approve : ''))
      : (typeof flags.approve === 'string' ? flags.approve : '')
    const rejectTarget = command === 'reject'
      ? (positionals[0] || (typeof flags.reject === 'string' ? flags.reject : ''))
      : (typeof flags.reject === 'string' ? flags.reject : '')
    if (approveTarget || rejectTarget) {
      const action = approveTarget ? 'approve' : 'reject'
      const targetId = approveTarget || rejectTarget
      const channel = typeof io.channel === 'string'
        ? io.channel
        : (process.env.MEMLEDGER_CHANNEL || 'cli')
      const res = setEntryApproval(rootArg ?? process.cwd(), targetId, action, {
        channel,
        approvedBy: typeof flags['operator-id'] === 'string' ? `operator:${flags['operator-id']}` : 'operator:cli',
      })
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    if (command === 'check') {
      const paths = splitCsv(flags.paths)
      if (paths.length === 0 && positionals.length > 0) paths.push(...positionals)
      const spec = byName.get('ledger_check')
      const res = await spec.execute(
        { root: rootArg, paths, query: typeof flags.query === 'string' ? flags.query : undefined },
        { channel: 'cli', workspaceRoot: rootArg },
      )
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    if (command === 'map') {
      const spec = byName.get('ledger_map')
      const res = await spec.execute(
        { root: rootArg, scope: typeof flags.scope === 'string' ? flags.scope : undefined },
        { channel: 'cli', workspaceRoot: rootArg },
      )
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    if (command === 'search') {
      const spec = byName.get('ledger_search')
      const cliScopeKeys = splitCsv(flags.scope || flags['scope-keys'])
      const res = await spec.execute(
        {
          root: rootArg,
          query: typeof flags.query === 'string' ? flags.query : (positionals[0] || ''),
          status: typeof flags.status === 'string' ? flags.status : undefined,
          anchor: typeof flags.anchor === 'string' ? flags.anchor : undefined,
          limit: flags.limit ? Number(flags.limit) : undefined,
          detail: flags.detail === true || flags.detail === 'true',
          all: flags.all === true || flags.all === 'true',
          ...(cliScopeKeys.length > 0 ? { scopeKeys: cliScopeKeys } : {}),
        },
        { channel: 'cli', workspaceRoot: rootArg },
      )
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    if (command === 'verify') {
      const spec = byName.get('ledger_verify')
      const res = await spec.execute(
        {
          root: rootArg,
          action: flags.secrets ? 'secrets' : 'anchors',
          ...(flags.limit ? { limit: Number(flags.limit) } : {}),
          ...(typeof flags['legacy-cutoff'] === 'string' ? { legacyCutoff: flags['legacy-cutoff'] } : {}),
        },
        { channel: 'cli', workspaceRoot: rootArg },
      )
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    if (command === 'add') {
      const isOperator = flags.operator === true || flags.operator === 'true'
      const authority = isOperator
        ? 'operator'
        : (typeof flags.authority === 'string' ? flags.authority : 'agent')
      const cliAddScope = splitCsv(flags.scope)
      const redactedArgs = redactEntryFields({
        title: flags.title,
        why: flags.why,
        background: typeof flags.background === 'string' ? flags.background : undefined,
        change: typeof flags.change === 'string' ? flags.change : undefined,
        tradeoff: typeof flags.tradeoff === 'string' ? flags.tradeoff : undefined,
        verify: typeof flags.verify === 'string' ? flags.verify : undefined,
        signals: splitCsv(flags.signals),
      })
      const spec = byName.get('ledger_add')
      const res = await spec.execute(
        {
          root: rootArg,
          title: redactedArgs.title,
          type: flags.type,
          status: flags.status,
          anchor: flags.anchor,
          why: redactedArgs.why,
          background: redactedArgs.background,
          change: redactedArgs.change,
          tradeoff: redactedArgs.tradeoff,
          repo: typeof flags.repo === 'string' ? flags.repo : undefined,
          commit: typeof flags.commit === 'string' ? flags.commit : undefined,
          verify: redactedArgs.verify,
          precondition: typeof flags.precondition === 'string' ? flags.precondition : undefined,
          contract: typeof flags.contract === 'string' ? flags.contract : undefined,
          requirement: typeof flags.requirement === 'string' ? flags.requirement : undefined,
          keywords: splitCsv(flags.keywords),
          signals: redactedArgs.signals,
          authority,
          ...(cliAddScope.length > 0 ? { scope: { keys: cliAddScope } } : {}),
          force: flags.force === true || flags.force === 'true',
        },
        {
          channel: 'cli',
          workspaceRoot: rootArg,
          isByPerson: isOperator,
          operator: isOperator,
          operatorId: typeof flags['operator-id'] === 'string' ? flags['operator-id'] : 'cli',
        },
      )
      printResult(res, asJson, stdout)
      return res.ok ? 0 : 1
    }

    stderr(`未知命令: ${command}\n\n${helpText()}\n`)
    return 1
  } finally {
    try { statsRegistry.dispose() } catch { /* best-effort */ }
    try { modelRegistry.saveAll() } catch { /* best-effort */ }
  }
}
