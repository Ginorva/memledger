// platform-adapters.js — Cross-platform configuration adapters for Claude Code & Codex.
//
// Provides idempotent, non-destructive setup and inspection for:
//   - Claude Code: .mcp.json / ~/.claude.json, .claude/settings.json (PostToolUse Hook), CLAUDE.md
//   - Codex:       .codex/config.toml / ~/.codex/config.toml, AGENTS.md
//
// Invariant: Never overwrite user settings outside MemLedger's own keys/markers.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BEGIN_MARKER,
  END_MARKER,
  buildRuleBlock,
  defaultClaudeMdPath,
  defaultCodexAgentsMdPath,
  ensureAgentsRulesInjected,
  isMemLedgerWorkspace,
} from './inject-rules.js'
import { TOOL_MODES } from './agent-tools.js'
import { MAP_RELATIVE } from './scanner-map.js'
import { ledgerPathOf } from './workspace-resolver.js'
import { resolveStorageRoot } from './vault.js'

const TOML_BEGIN = '# BEGIN MEMLEDGER MCP'
const TOML_END = '# END MEMLEDGER MCP'

function packageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

export function defaultMcpBinPath() {
  return join(packageRoot(), 'bin', 'memledger-mcp.js')
}

export function defaultHookBinPath() {
  return join(packageRoot(), 'bin', 'memledger-hook.js')
}

export function isNpxCachePath(filePath) {
  return /[\\/]_npx[\\/]/.test(String(filePath ?? ''))
}

function resolveMcpLaunch({ platform, mode, scope, root, portable, mcpBin, useNpx }) {
  const safeMode = TOOL_MODES.includes(mode) ? mode : 'core'
  const fallbackBin = defaultMcpBinPath()
  const shouldUseNpx = useNpx === true || (!mcpBin && isNpxCachePath(fallbackBin))
  const args = shouldUseNpx
    ? ['-y', '--package=dsh-memledger', 'memledger-mcp', `--platform=${platform}`, `--mode=${safeMode}`]
    : [mcpBin ? resolve(mcpBin) : fallbackBin, `--platform=${platform}`, `--mode=${safeMode}`]
  if (scope === 'project' && root && !portable) {
    args.push('--root', resolve(root))
  }
  return { command: shouldUseNpx ? 'npx' : 'node', args }
}

function resolveHookCommand({ hookBin, useNpx, platform = 'claude' }) {
  const fallbackBin = defaultHookBinPath()
  const shouldUseNpx = useNpx === true || (!hookBin && isNpxCachePath(fallbackBin))
  if (shouldUseNpx) {
    return `npx -y --package=dsh-memledger memledger-hook --platform=${platform}`
  }
  return `node ${quoteCommandArg(hookBin ? resolve(hookBin) : fallbackBin)} --platform=${platform}`
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return {}
  const raw = readFileSync(filePath, 'utf-8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function writeJsonSafe(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8')
}

function quoteCommandArg(p) {
  return `"${String(p).replace(/"/g, '\\"')}"`
}

function buildMcpArgs({ platform, mode, root, portable }) {
  const safeMode = TOOL_MODES.includes(mode) ? mode : 'core'
  const args = [defaultMcpBinPath(), `--platform=${platform}`, `--mode=${safeMode}`]
  if (root && !portable) {
    args.push('--root', resolve(root))
  }
  return args
}

/**
 * Configure Claude Code (MCP server + PostToolUse failure-recall hook + CLAUDE.md rules).
 */
export function configureClaude(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()
  const hookBin = options.hookBin ? resolve(options.hookBin) : defaultHookBinPath()

  const mcpConfigPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.claude.json')
      : join(root, '.mcp.json')

  const settingsPath = options.settingsPath
    ? resolve(options.settingsPath)
    : scope === 'user'
      ? join(homedir(), '.claude', 'settings.json')
      : join(root, '.claude', 'settings.json')

  const claudeMdPath = options.claudeMdPath
    ? resolve(options.claudeMdPath)
    : scope === 'user'
      ? defaultClaudeMdPath()
      : defaultClaudeMdPath(root)

  const launch = resolveMcpLaunch({
    platform: 'claude',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  // 1. MCP config (.mcp.json or ~/.claude.json)
  const mcpDoc = readJsonSafe(mcpConfigPath)
  const prevServers = mcpDoc.mcpServers && typeof mcpDoc.mcpServers === 'object' ? mcpDoc.mcpServers : {}
  const nextMcpDoc = {
    ...mcpDoc,
    mcpServers: {
      ...prevServers,
      memledger: {
        type: 'stdio',
        command: launch.command,
        args: launch.args,
      },
    },
  }
  if (!dryRun) {
    writeJsonSafe(mcpConfigPath, nextMcpDoc)
  }

  // 2. Claude Code PostToolUse hook (.claude/settings.json)
  const hookCommand = resolveHookCommand({ hookBin: options.hookBin, useNpx: options.useNpx })
  const settingsDoc = readJsonSafe(settingsPath)
  const prevHooks = settingsDoc.hooks && typeof settingsDoc.hooks === 'object' ? settingsDoc.hooks : {}
  const prevPost = Array.isArray(prevHooks.PostToolUse) ? [...prevHooks.PostToolUse] : []
  const memledgerHookEntry = {
    matcher: '*',
    hooks: [
      {
        type: 'command',
        command: hookCommand,
      },
    ],
  }
  const existingIdx = prevPost.findIndex((item) =>
    Array.isArray(item?.hooks) &&
    item.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('memledger-hook')),
  )
  if (existingIdx >= 0) {
    prevPost[existingIdx] = memledgerHookEntry
  } else {
    prevPost.push(memledgerHookEntry)
  }
  const nextSettingsDoc = {
    ...settingsDoc,
    hooks: {
      ...prevHooks,
      PostToolUse: prevPost,
    },
  }
  if (!dryRun) {
    writeJsonSafe(settingsPath, nextSettingsDoc)
  }

  // 3. CLAUDE.md rule injection (for user scope, require MemLedger workspace if root passed)
  let rulesResult
  if (dryRun) {
    rulesResult = { ok: true, path: claudeMdPath, updated: false, dryRun: true }
  } else if (scope === 'user') {
    rulesResult = ensureAgentsRulesInjected(claudeMdPath, {
      variant: options.variant === 'pointers' ? 'pointers' : 'search',
      workspaceRoot: root,
    })
  } else {
    rulesResult = ensureAgentsRulesInjected(claudeMdPath, {
      variant: options.variant === 'pointers' ? 'pointers' : 'search',
    })
  }

  return {
    ok: true,
    platform: 'claude',
    scope,
    mode,
    dryRun,
    files: {
      mcpConfig: mcpConfigPath,
      settings: settingsPath,
      rules: claudeMdPath,
    },
    rulesResult,
    mcpEntry: nextMcpDoc.mcpServers.memledger,
  }
}

export function buildCodexTomlBlock(options = {}) {
  const launch = resolveMcpLaunch({
    platform: 'codex',
    mode: options.mode,
    scope: options.scope,
    root: options.root,
    portable: options.portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })
  const serializedArgs = launch.args.map((a) => JSON.stringify(a)).join(', ')
  return [
    TOML_BEGIN,
    '[mcp_servers.memledger]',
    `command = ${JSON.stringify(launch.command)}`,
    `args = [${serializedArgs}]`,
    'enabled = true',
    TOML_END,
  ].join('\n')
}

export function upsertCodexToml(currentContent, block) {
  const content = String(currentContent ?? '')
  const beginIdx = content.indexOf(TOML_BEGIN)
  const endIdx = content.indexOf(TOML_END)
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = content.slice(0, beginIdx)
    const after = content.slice(endIdx + TOML_END.length)
    return (before + block + after).replace(/\n{3,}/g, '\n\n')
  }

  // Replace an existing unmanaged [mcp_servers.memledger] section if present
  const headerRe = /^[ \t]*\[mcp_servers\.memledger\][ \t]*$/m
  const match = headerRe.exec(content)
  if (match) {
    const sectionStart = match.index
    const rest = content.slice(sectionStart + match[0].length)
    const nextSectionMatch = /\r?\n[ \t]*\[[^\]]+\]/.exec(rest)
    const sectionEnd = nextSectionMatch
      ? sectionStart + match[0].length + nextSectionMatch.index
      : content.length
    const before = content.slice(0, sectionStart).replace(/\n+$/, '')
    const after = content.slice(sectionEnd).replace(/^\n+/, '')
    const joined = [before, block, after].filter(Boolean).join('\n\n')
    return joined + '\n'
  }

  if (!content.trim()) {
    return block + '\n'
  }
  const sep = content.endsWith('\n') ? '\n' : '\n\n'
  return content + sep + block + '\n'
}

/**
 * Configure Codex (MCP server in config.toml + AGENTS.md rules).
 */
export function configureCodex(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const codexConfigPath = options.codexConfigPath
    ? resolve(options.codexConfigPath)
    : scope === 'user'
      ? join(homedir(), '.codex', 'config.toml')
      : join(root, '.codex', 'config.toml')

  const agentsMdPath = options.agentsMdPath
    ? resolve(options.agentsMdPath)
    : scope === 'user'
      ? defaultCodexAgentsMdPath()
      : defaultCodexAgentsMdPath(root)

  const tomlBlock = buildCodexTomlBlock({
    mode,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
    scope,
    root,
    portable,
  })
  const prevToml = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf-8') : ''
  const nextToml = upsertCodexToml(prevToml, tomlBlock)

  if (!dryRun) {
    mkdirSync(dirname(codexConfigPath), { recursive: true })
    writeFileSync(codexConfigPath, nextToml, 'utf-8')
  }

  let rulesResult
  if (dryRun) {
    rulesResult = { ok: true, path: agentsMdPath, updated: false, dryRun: true }
  } else if (scope === 'user') {
    rulesResult = ensureAgentsRulesInjected(agentsMdPath, {
      variant: options.variant === 'pointers' ? 'pointers' : 'search',
      workspaceRoot: root,
    })
  } else {
    rulesResult = ensureAgentsRulesInjected(agentsMdPath, {
      variant: options.variant === 'pointers' ? 'pointers' : 'search',
    })
  }

  return {
    ok: true,
    platform: 'codex',
    scope,
    mode,
    dryRun,
    files: {
      codexConfig: codexConfigPath,
      rules: agentsMdPath,
    },
    rulesResult,
    tomlBlock,
  }
}

/**
 * Generic `mcpServers.<name>` JSON merger (shared by Cursor, Windsurf, Cline, Gemini CLI).
 */
function mergeMcpServersFile(filePath, launch, extraFields = {}, dryRun = false) {
  const doc = readJsonSafe(filePath)
  const prevServers = doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {}
  const nextDoc = {
    ...doc,
    mcpServers: {
      ...prevServers,
      memledger: {
        command: launch.command,
        args: launch.args,
        ...extraFields,
      },
    },
  }
  if (!dryRun) {
    writeJsonSafe(filePath, nextDoc)
  }
  return nextDoc.mcpServers.memledger
}

function buildCursorMdcContent(variant = 'search') {
  const ruleBlock = buildRuleBlock(variant)
  return [
    '---',
    'description: MemLedger 空间骨架地图与时间变更台账双闭环工作流（改前查重、改后入册、禁用行号锚点）',
    'alwaysApply: true',
    '---',
    '',
    ruleBlock,
    '',
  ].join('\n')
}

/**
 * Configure Cursor (.cursor/mcp.json + .cursor/rules/memledger.mdc).
 */
export function configureCursor(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const mcpConfigPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.cursor', 'mcp.json')
      : join(root, '.cursor', 'mcp.json')

  const rulesPath = options.rulesPath
    ? resolve(options.rulesPath)
    : join(root, '.cursor', 'rules', 'memledger.mdc')

  const launch = resolveMcpLaunch({
    platform: 'cursor',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  const mcpEntry = mergeMcpServersFile(mcpConfigPath, launch, {}, dryRun)
  let rulesResult = { ok: true, path: rulesPath, updated: false, dryRun }
  if (!dryRun) {
    const mdc = buildCursorMdcContent(options.variant === 'pointers' ? 'pointers' : 'search')
    const prev = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf-8') : ''
    if (prev !== mdc) {
      mkdirSync(dirname(rulesPath), { recursive: true })
      writeFileSync(rulesPath, mdc, 'utf-8')
      rulesResult = { ok: true, path: rulesPath, updated: true, reason: prev ? 'refreshed' : 'created' }
    } else {
      rulesResult = { ok: true, path: rulesPath, updated: false, reason: 'up-to-date' }
    }
  }

  return {
    ok: true,
    platform: 'cursor',
    scope,
    mode,
    dryRun,
    files: {
      mcpConfig: mcpConfigPath,
      rules: rulesPath,
    },
    rulesResult,
    mcpEntry,
  }
}

/**
 * Configure Windsurf (~/.codeium/windsurf/mcp_config.json or project .windsurf/mcp_config.json + .windsurf/rules/memledger.md).
 */
export function configureWindsurf(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const mcpConfigPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.codeium', 'windsurf', 'mcp_config.json')
      : join(root, '.windsurf', 'mcp_config.json')

  const rulesPath = options.rulesPath
    ? resolve(options.rulesPath)
    : join(root, '.windsurf', 'rules', 'memledger.md')

  const launch = resolveMcpLaunch({
    platform: 'windsurf',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  const mcpEntry = mergeMcpServersFile(mcpConfigPath, launch, {}, dryRun)
  const rulesResult = dryRun
    ? { ok: true, path: rulesPath, updated: false, dryRun: true }
    : ensureAgentsRulesInjected(rulesPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search' })

  return {
    ok: true,
    platform: 'windsurf',
    scope,
    mode,
    dryRun,
    files: {
      mcpConfig: mcpConfigPath,
      rules: rulesPath,
    },
    rulesResult,
    mcpEntry,
  }
}

/**
 * Configure Cline (.cline/mcp_settings.json + .clinerules/memledger.md).
 */
export function configureCline(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const mcpConfigPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.cline', 'mcp_settings.json')
      : join(root, '.cline', 'mcp_settings.json')

  const rulesPath = options.rulesPath
    ? resolve(options.rulesPath)
    : join(root, '.clinerules', 'memledger.md')

  const launch = resolveMcpLaunch({
    platform: 'cline',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  const mcpEntry = mergeMcpServersFile(mcpConfigPath, launch, { disabled: false }, dryRun)
  const rulesResult = dryRun
    ? { ok: true, path: rulesPath, updated: false, dryRun: true }
    : ensureAgentsRulesInjected(rulesPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search' })

  return {
    ok: true,
    platform: 'cline',
    scope,
    mode,
    dryRun,
    files: {
      mcpConfig: mcpConfigPath,
      rules: rulesPath,
    },
    rulesResult,
    mcpEntry,
  }
}

/**
 * Configure OpenCode (opencode.json local MCP + AGENTS.md).
 */
export function configureOpenCode(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const configPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.config', 'opencode', 'opencode.json')
      : join(root, 'opencode.json')

  const agentsMdPath = options.agentsMdPath
    ? resolve(options.agentsMdPath)
    : scope === 'user'
      ? join(homedir(), '.config', 'opencode', 'AGENTS.md')
      : defaultCodexAgentsMdPath(root)

  const launch = resolveMcpLaunch({
    platform: 'opencode',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })
  const cmd = [launch.command, ...launch.args]

  const doc = readJsonSafe(configPath)
  const prevMcp = doc.mcp && typeof doc.mcp === 'object' ? doc.mcp : {}
  const memledgerEntry = {
    type: 'local',
    command: cmd,
    enabled: true,
  }
  const nextDoc = {
    ...doc,
    mcp: {
      ...prevMcp,
      memledger: memledgerEntry,
    },
  }
  if (!dryRun) {
    writeJsonSafe(configPath, nextDoc)
  }

  const rulesResult = dryRun
    ? { ok: true, path: agentsMdPath, updated: false, dryRun: true }
    : scope === 'user'
      ? ensureAgentsRulesInjected(agentsMdPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search', workspaceRoot: root })
      : ensureAgentsRulesInjected(agentsMdPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search' })

  return {
    ok: true,
    platform: 'opencode',
    scope,
    mode,
    dryRun,
    files: {
      opencodeConfig: configPath,
      rules: agentsMdPath,
    },
    rulesResult,
    mcpEntry: memledgerEntry,
  }
}

/**
 * Configure Gemini CLI (.gemini/settings.json + GEMINI.md).
 */
export function configureGemini(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true
  const mcpBin = options.mcpBin ? resolve(options.mcpBin) : defaultMcpBinPath()

  const settingsPath = options.mcpConfigPath
    ? resolve(options.mcpConfigPath)
    : scope === 'user'
      ? join(homedir(), '.gemini', 'settings.json')
      : join(root, '.gemini', 'settings.json')

  const geminiMdPath = options.rulesPath
    ? resolve(options.rulesPath)
    : scope === 'user'
      ? join(homedir(), '.gemini', 'GEMINI.md')
      : join(root, 'GEMINI.md')

  const launch = resolveMcpLaunch({
    platform: 'gemini',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  const mcpEntry = mergeMcpServersFile(settingsPath, launch, {}, dryRun)
  const rulesResult = dryRun
    ? { ok: true, path: geminiMdPath, updated: false, dryRun: true }
    : scope === 'user'
      ? ensureAgentsRulesInjected(geminiMdPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search', workspaceRoot: root })
      : ensureAgentsRulesInjected(geminiMdPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search' })

  return {
    ok: true,
    platform: 'gemini',
    scope,
    mode,
    dryRun,
    files: {
      geminiSettings: settingsPath,
      rules: geminiMdPath,
    },
    rulesResult,
    mcpEntry,
  }
}

/**
 * Configure WorkBuddy (.workbuddy/mcp.json + .workbuddy/settings.json PostToolUse hooks +
 * .workbuddy/skills/memledger/SKILL.md + AGENTS.md/CODEBUDDY.md or ~/.workbuddy/rules/memledger.md).
 */
export function configureWorkBuddy(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const scope = options.scope === 'user' ? 'user' : 'project'
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const portable = options.portable === true
  const dryRun = options.dryRun === true

  const wbBase = scope === 'user' ? join(homedir(), '.workbuddy') : join(root, '.workbuddy')
  const mcpConfigPath = options.mcpConfigPath ? resolve(options.mcpConfigPath) : join(wbBase, 'mcp.json')
  const settingsPath = options.settingsPath ? resolve(options.settingsPath) : join(wbBase, 'settings.json')
  const skillPath = options.skillPath ? resolve(options.skillPath) : join(wbBase, 'skills', 'memledger', 'SKILL.md')
  const rulesPath = options.rulesPath
    ? resolve(options.rulesPath)
    : scope === 'user'
      ? join(wbBase, 'rules', 'memledger.md')
      : (existsSync(join(root, 'CODEBUDDY.md')) ? join(root, 'CODEBUDDY.md') : defaultCodexAgentsMdPath(root))

  const launch = resolveMcpLaunch({
    platform: 'workbuddy',
    mode,
    scope,
    root,
    portable,
    mcpBin: options.mcpBin,
    useNpx: options.useNpx,
  })

  // 1. MCP config (.workbuddy/mcp.json or ~/.workbuddy/mcp.json)
  const mcpEntry = mergeMcpServersFile(mcpConfigPath, launch, {}, dryRun)

  // 2. PostToolUse + PostToolUseFailure hooks (.workbuddy/settings.json)
  const hookCommand = resolveHookCommand({ hookBin: options.hookBin, useNpx: options.useNpx, platform: 'workbuddy' })
  const settingsDoc = readJsonSafe(settingsPath)
  const prevHooks = settingsDoc.hooks && typeof settingsDoc.hooks === 'object' ? settingsDoc.hooks : {}
  const upsertHookArray = (arr) => {
    const nextArr = Array.isArray(arr) ? [...arr] : []
    const entry = { matcher: '*', hooks: [{ type: 'command', command: hookCommand }] }
    const idx = nextArr.findIndex((item) =>
      Array.isArray(item?.hooks) &&
      item.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('memledger-hook')),
    )
    if (idx >= 0) nextArr[idx] = entry
    else nextArr.push(entry)
    return nextArr
  }
  const nextSettingsDoc = {
    ...settingsDoc,
    hooks: {
      ...prevHooks,
      PostToolUse: upsertHookArray(prevHooks.PostToolUse),
      PostToolUseFailure: upsertHookArray(prevHooks.PostToolUseFailure),
    },
  }
  if (!dryRun) {
    writeJsonSafe(settingsPath, nextSettingsDoc)
  }

  // 3. Skill sync (.workbuddy/skills/memledger/SKILL.md)
  const srcSkillPath = join(packageRoot(), 'skills', 'memledger', 'SKILL.md')
  let skillSynced = false
  if (!dryRun && existsSync(srcSkillPath)) {
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(skillPath, readFileSync(srcSkillPath, 'utf-8'), 'utf-8')
    skillSynced = true
  }

  // 4. Rules injection
  const rulesResult = dryRun
    ? { ok: true, path: rulesPath, updated: false, dryRun: true }
    : scope === 'user'
      ? ensureAgentsRulesInjected(rulesPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search', workspaceRoot: root })
      : ensureAgentsRulesInjected(rulesPath, { variant: options.variant === 'pointers' ? 'pointers' : 'search' })

  return {
    ok: true,
    platform: 'workbuddy',
    scope,
    mode,
    dryRun,
    files: {
      mcpConfig: mcpConfigPath,
      settings: settingsPath,
      skill: skillPath,
      rules: rulesPath,
    },
    skillSynced,
    rulesResult,
    mcpEntry,
    trustNote: 'WorkBuddy 首次接入需在「插件 / MCP 服务器」面板对 memledger 点一次 Trust 后生效。',
  }
}

/**
 * Inspect workspace and cross-platform integration readiness.
 */
export function inspectPlatformStatus(options = {}) {
  const root = options.root ? resolve(options.root) : process.cwd()
  const hasLedger = existsSync(ledgerPathOf(root))
  const hasMap = existsSync(join(resolveStorageRoot(root), MAP_RELATIVE))
  const hasPortableConfig = existsSync(join(root, '.memledger.json'))
  const hasDshConfig = existsSync(join(root, '.dsh', 'memledger.json'))

  const projectMcpPath = join(root, '.mcp.json')
  const projectClaudeSettingsPath = join(root, '.claude', 'settings.json')
  const projectClaudeMdPath = defaultClaudeMdPath(root)
  const projectCodexConfigPath = join(root, '.codex', 'config.toml')
  const projectAgentsMdPath = defaultCodexAgentsMdPath(root)
  const projectCursorMcpPath = join(root, '.cursor', 'mcp.json')
  const projectCursorRulePath = join(root, '.cursor', 'rules', 'memledger.mdc')
  const projectWindsurfMcpPath = join(root, '.windsurf', 'mcp_config.json')
  const projectWindsurfRulePath = join(root, '.windsurf', 'rules', 'memledger.md')
  const projectClineMcpPath = join(root, '.cline', 'mcp_settings.json')
  const projectClineRulePath = join(root, '.clinerules', 'memledger.md')
  const projectOpenCodePath = join(root, 'opencode.json')
  const projectGeminiSettingsPath = join(root, '.gemini', 'settings.json')
  const projectGeminiMdPath = join(root, 'GEMINI.md')
  const projectWorkBuddyMcpPath = join(root, '.workbuddy', 'mcp.json')
  const projectWorkBuddySettingsPath = join(root, '.workbuddy', 'settings.json')
  const projectWorkBuddySkillPath = join(root, '.workbuddy', 'skills', 'memledger', 'SKILL.md')
  const projectCodeBuddyMdPath = join(root, 'CODEBUDDY.md')

  const userClaudeConfigPath = options.claudeUserConfigPath
    ? resolve(options.claudeUserConfigPath)
    : join(homedir(), '.claude.json')
  const userClaudeSettingsPath = options.claudeUserSettingsPath
    ? resolve(options.claudeUserSettingsPath)
    : join(homedir(), '.claude', 'settings.json')
  const userCodexConfigPath = options.codexUserConfigPath
    ? resolve(options.codexUserConfigPath)
    : join(homedir(), '.codex', 'config.toml')
  const userCursorMcpPath = options.cursorUserConfigPath
    ? resolve(options.cursorUserConfigPath)
    : join(homedir(), '.cursor', 'mcp.json')
  const userWindsurfMcpPath = options.windsurfUserConfigPath
    ? resolve(options.windsurfUserConfigPath)
    : join(homedir(), '.codeium', 'windsurf', 'mcp_config.json')
  const userOpenCodePath = options.openCodeUserConfigPath
    ? resolve(options.openCodeUserConfigPath)
    : join(homedir(), '.config', 'opencode', 'opencode.json')
  const userGeminiSettingsPath = options.geminiUserConfigPath
    ? resolve(options.geminiUserConfigPath)
    : join(homedir(), '.gemini', 'settings.json')
  const userWorkBuddyMcpPath = options.workbuddyUserMcpPath
    ? resolve(options.workbuddyUserMcpPath)
    : join(homedir(), '.workbuddy', 'mcp.json')
  const userWorkBuddyAiMcpPath = join(homedir(), '.workbuddy-ai', 'mcp.json')
  const userWorkBuddySettingsPath = options.workbuddyUserSettingsPath
    ? resolve(options.workbuddyUserSettingsPath)
    : join(homedir(), '.workbuddy', 'settings.json')
  const userWorkBuddySkillPath = options.workbuddyUserSkillPath
    ? resolve(options.workbuddyUserSkillPath)
    : join(homedir(), '.workbuddy', 'skills', 'memledger', 'SKILL.md')
  const userWorkBuddyRulesPath = options.workbuddyUserRulesPath
    ? resolve(options.workbuddyUserRulesPath)
    : join(homedir(), '.workbuddy', 'rules', 'memledger.md')

  const hasMcpServer = (filePath) => {
    try {
      const doc = readJsonSafe(filePath)
      return Boolean(doc?.mcpServers?.memledger)
    } catch {
      return false
    }
  }
  const hasOpenCodeMcp = (filePath) => {
    try {
      const doc = readJsonSafe(filePath)
      return Boolean(doc?.mcp?.memledger || doc?.mcp?.servers?.memledger)
    } catch {
      return false
    }
  }
  const hasClaudeHook = (filePath) => {
    try {
      const doc = readJsonSafe(filePath)
      const list = doc?.hooks?.PostToolUse
      return Array.isArray(list) && list.some((item) =>
        Array.isArray(item?.hooks) &&
        item.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('memledger-hook')),
      )
    } catch {
      return false
    }
  }
  const hasRuleBlock = (filePath) => {
    try {
      if (!existsSync(filePath)) return false
      const text = readFileSync(filePath, 'utf-8')
      return text.includes(BEGIN_MARKER) && text.includes(END_MARKER)
    } catch {
      return false
    }
  }
  const hasCodexMcp = (filePath) => {
    try {
      if (!existsSync(filePath)) return false
      const text = readFileSync(filePath, 'utf-8')
      return text.includes('[mcp_servers.memledger]')
    } catch {
      return false
    }
  }

  return {
    root,
    workspace: {
      isMemLedgerWorkspace: isMemLedgerWorkspace(root),
      hasLedger,
      hasMap,
      hasConfig: hasPortableConfig || hasDshConfig,
    },
    claude: {
      projectMcp: hasMcpServer(projectMcpPath),
      userMcp: hasMcpServer(userClaudeConfigPath),
      projectHook: hasClaudeHook(projectClaudeSettingsPath),
      userHook: hasClaudeHook(userClaudeSettingsPath),
      projectRules: hasRuleBlock(projectClaudeMdPath),
    },
    codex: {
      projectMcp: hasCodexMcp(projectCodexConfigPath),
      userMcp: hasCodexMcp(userCodexConfigPath),
      projectRules: hasRuleBlock(projectAgentsMdPath),
    },
    cursor: {
      projectMcp: hasMcpServer(projectCursorMcpPath),
      userMcp: hasMcpServer(userCursorMcpPath),
      projectRules: hasRuleBlock(projectCursorRulePath),
    },
    windsurf: {
      projectMcp: hasMcpServer(projectWindsurfMcpPath),
      userMcp: hasMcpServer(userWindsurfMcpPath),
      projectRules: hasRuleBlock(projectWindsurfRulePath),
    },
    cline: {
      projectMcp: hasMcpServer(projectClineMcpPath),
      projectRules: hasRuleBlock(projectClineRulePath),
    },
    opencode: {
      projectMcp: hasOpenCodeMcp(projectOpenCodePath),
      userMcp: hasOpenCodeMcp(userOpenCodePath),
      projectRules: hasRuleBlock(projectAgentsMdPath),
    },
    gemini: {
      projectMcp: hasMcpServer(projectGeminiSettingsPath),
      userMcp: hasMcpServer(userGeminiSettingsPath),
      projectRules: hasRuleBlock(projectGeminiMdPath),
    },
    workbuddy: {
      projectMcp: hasMcpServer(projectWorkBuddyMcpPath),
      userMcp: hasMcpServer(userWorkBuddyMcpPath) || hasMcpServer(userWorkBuddyAiMcpPath),
      projectHook: hasClaudeHook(projectWorkBuddySettingsPath),
      userHook: hasClaudeHook(userWorkBuddySettingsPath),
      projectSkill: existsSync(projectWorkBuddySkillPath),
      userSkill: existsSync(userWorkBuddySkillPath),
      projectRules: hasRuleBlock(projectCodeBuddyMdPath) || hasRuleBlock(projectAgentsMdPath),
      userRules: hasRuleBlock(userWorkBuddyRulesPath),
    },
    bins: {
      mcp: defaultMcpBinPath(),
      hook: defaultHookBinPath(),
    },
  }
}

export { buildMcpArgs }
