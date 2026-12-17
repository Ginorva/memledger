// Smoke test for cross-platform adapters (Claude Code / Codex), PostToolUse Hook,
// CLI commands (including --operator), and concurrent ledger write lock.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleHookPayload } from '../lib/hook-handler.js'
import { configureClaude, configureCodex, configureWorkBuddy, inspectPlatformStatus, isNpxCachePath } from '../lib/platform-adapters.js'
import { parseCliArgs, runCli } from '../lib/cli.js'
import { withLedgerLock } from '../lib/ledger-manager.js'
import { isValidProgramName } from '../lib/suite.js'
import { readEntries } from '../lib/workspace-resolver.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-cross-platform')
const REPO = join(LAB, 'workspace')
const NON_LEDGER = mkdtempSync(join(tmpdir(), 'ml-non-ledger-'))

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function runHookSubprocess(payload, args = []) {
  const binPath = join(ROOT, 'bin', 'memledger-hook.js')
  return await new Promise((resolveProc, rejectProc) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString('utf-8') })
    child.stderr.on('data', (d) => { err += d.toString('utf-8') })
    child.on('error', rejectProc)
    child.on('close', (code) => resolveProc({ code, stdout: out.trim(), stderr: err.trim() }))
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(REPO, 'src'), { recursive: true })
  mkdirSync(join(REPO, 'docs'), { recursive: true })
  mkdirSync(NON_LEDGER, { recursive: true })

  writeFileSync(join(REPO, 'src', 'worker.js'), 'export function runWorker() { return true }\nexport function shutdownWorker() { return false }\n', 'utf-8')
  writeFileSync(join(REPO, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261202-01 · 禁止使用 pwsh && 连接符

- **日期**：2026-12-02
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **信号**：InvalidEndOfLine, 有效语句分隔符
- **背景**：Windows PowerShell 5.1 不支持 &&
- **改动**：改用分号 ;
- **为什么**：使用分号替代 && 才能兼容 PowerShell 5.1
- **取舍**：无
- **锚点**：src/worker.js::runWorker
- **commit**：abc111
- **验收**：echo ok
- **关键词**：PowerShell, 分隔符

<!-- 条目:END -->
`, 'utf-8')

  try {
    console.log('1. Claude Code PostToolUse Hook (Failure-to-Recall):')
    const hookSkipNonLedger = handleHookPayload({
      session_id: 's1',
      cwd: NON_LEDGER,
      tool_name: 'Bash',
      tool_response: { exitCode: 1, stderr: 'InvalidEndOfLine 有效语句分隔符' },
    })
    check('hook skips non-ledger workspace', !hookSkipNonLedger.pushed && hookSkipNonLedger.reason === 'non-ledger-workspace')

    const hookZeroExit = handleHookPayload({
      session_id: 's1',
      cwd: REPO,
      tool_name: 'Bash',
      tool_response: { exitCode: 0, stdout: 'InvalidEndOfLine 有效语句分隔符' },
    })
    check('hook never triggers when exitCode === 0', !hookZeroExit.pushed && hookZeroExit.reason === 'not-failed')

    const hookSelfTool = handleHookPayload({
      session_id: 's1',
      cwd: REPO,
      tool_name: 'mcp__memledger__ledger_check',
      tool_response: { is_error: true, text: 'InvalidEndOfLine 有效语句分隔符' },
    })
    check('hook ignores memledger self-tools', !hookSelfTool.pushed && hookSelfTool.reason === 'self-tool')

    const cachePath = join(LAB, 'hook-cache.json')
    const hookHit = handleHookPayload({
      session_id: 's1',
      cwd: REPO,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { exit_code: 1, stderr: 'ParserError: InvalidEndOfLine 有效语句分隔符' },
    }, { cachePath })
    check('hook matches failure signal and emits Claude additionalContext', hookHit.pushed === true && hookHit.output?.hookSpecificOutput?.hookEventName === 'PostToolUse' && hookHit.output.hookSpecificOutput.additionalContext.includes('CL-20261202-01'))

    const hookDedup = handleHookPayload({
      session_id: 's1',
      cwd: REPO,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { exit_code: 1, stderr: 'ParserError: InvalidEndOfLine 有效语句分隔符' },
    }, { cachePath })
    check('hook deduplicates repeated failure within same session', hookDedup.matched === true && hookDedup.pushed === false && hookDedup.reason === 'deduplicated')

    const hookProc = await runHookSubprocess({
      session_id: 's-subproc',
      cwd: REPO,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { exitCode: 1, stderr: 'InvalidEndOfLine 有效语句分隔符' },
    })
    check('subprocess hook exits 0 and emits valid JSON', hookProc.code === 0 && JSON.parse(hookProc.stdout).hookSpecificOutput.additionalContext.includes('CL-20261202-01'), hookProc.stderr)

    console.log('2. Claude Code & Codex Platform Adapters (idempotent merge):')
    const claudeMcpPath = join(REPO, '.mcp.json')
    const claudeSettingsPath = join(REPO, '.claude', 'settings.json')
    const claudeMdPath = join(REPO, 'CLAUDE.md')
    writeFileSync(claudeMcpPath, JSON.stringify({ mcpServers: { existingServer: { command: 'echo', args: ['hi'] } } }, null, 2), 'utf-8')
    mkdirSync(join(REPO, '.claude'), { recursive: true })
    writeFileSync(claudeSettingsPath, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo custom' }] }] } }, null, 2), 'utf-8')
    writeFileSync(claudeMdPath, '# Custom Claude Rules\n\nKeep me.\n', 'utf-8')

    configureClaude({
      root: REPO,
      scope: 'project',
      mode: 'core',
      mcpConfigPath: claudeMcpPath,
      settingsPath: claudeSettingsPath,
      claudeMdPath,
    })
    configureClaude({
      root: REPO,
      scope: 'project',
      mode: 'core',
      mcpConfigPath: claudeMcpPath,
      settingsPath: claudeSettingsPath,
      claudeMdPath,
    })
    const claudeMcp = JSON.parse(readFileSync(claudeMcpPath, 'utf-8'))
    const claudeSettings = JSON.parse(readFileSync(claudeSettingsPath, 'utf-8'))
    const claudeMd = readFileSync(claudeMdPath, 'utf-8')
    check('Claude .mcp.json preserves existing server and adds memledger', Boolean(claudeMcp.mcpServers.existingServer && claudeMcp.mcpServers.memledger))
    check('Claude settings.json keeps custom hook and adds exactly 1 memledger hook', claudeSettings.hooks.PostToolUse.length === 2 && claudeSettings.permissions.allow[0] === 'Read')
    check('CLAUDE.md preserves custom text and injects rule block', claudeMd.includes('# Custom Claude Rules') && claudeMd.includes('BEGIN DSH-MEMLEDGER-RULES'))

    const codexTomlPath = join(REPO, '.codex', 'config.toml')
    const agentsMdPath = join(REPO, 'AGENTS.md')
    mkdirSync(join(REPO, '.codex'), { recursive: true })
    writeFileSync(codexTomlPath, 'model = "gpt-5-codex"\n\n[mcp_servers.other]\ncommand = "echo"\n', 'utf-8')
    writeFileSync(agentsMdPath, '# Project Agents\n', 'utf-8')

    configureCodex({
      root: REPO,
      scope: 'project',
      mode: 'core',
      codexConfigPath: codexTomlPath,
      agentsMdPath,
    })
    configureCodex({
      root: REPO,
      scope: 'project',
      mode: 'core',
      codexConfigPath: codexTomlPath,
      agentsMdPath,
    })
    const codexToml = readFileSync(codexTomlPath, 'utf-8')
    const agentsMd = readFileSync(agentsMdPath, 'utf-8')
    check('Codex config.toml preserves existing model/server', codexToml.includes('model = "gpt-5-codex"') && codexToml.includes('[mcp_servers.other]'))
    check('Codex config.toml inserts exactly one [mcp_servers.memledger]', (codexToml.match(/\[mcp_servers\.memledger\]/g) ?? []).length === 1)
    check('Codex AGENTS.md preserves custom text and injects rule block', agentsMd.includes('# Project Agents') && agentsMd.includes('BEGIN DSH-MEMLEDGER-RULES'))

    const status = inspectPlatformStatus({
      root: REPO,
      claudeUserConfigPath: join(LAB, 'none-claude.json'),
      claudeUserSettingsPath: join(LAB, 'none-settings.json'),
      codexUserConfigPath: join(LAB, 'none-codex.toml'),
      cursorUserConfigPath: join(LAB, 'none-cursor.json'),
      windsurfUserConfigPath: join(LAB, 'none-windsurf.json'),
      openCodeUserConfigPath: join(LAB, 'none-opencode.json'),
      geminiUserConfigPath: join(LAB, 'none-gemini.json'),
    })
    check('inspectPlatformStatus detects project Claude & Codex readiness', status.claude.projectMcp && status.claude.projectHook && status.claude.projectRules && status.codex.projectMcp && status.codex.projectRules)

    console.log('2b. Multi-IDE / Agent Adapters (Cursor, Windsurf, Cline, OpenCode, Gemini CLI, WorkBuddy):')
    let everyOut = ''
    const everyCode = await runCli([
      'init',
      '--root', REPO,
      '--target', 'cursor,windsurf,cline,opencode,gemini,workbuddy',
      '--scope', 'project',
      '--mode', 'core',
      '--json',
    ], { stdout: (s) => { everyOut += s }, stderr: () => {} })
    check('CLI init configures all 6 additional platforms cleanly', everyCode === 0 && JSON.parse(everyOut).results.length === 6, everyOut)
    const cursorMcp = JSON.parse(readFileSync(join(REPO, '.cursor', 'mcp.json'), 'utf-8'))
    const cursorMdc = readFileSync(join(REPO, '.cursor', 'rules', 'memledger.mdc'), 'utf-8')
    check('Cursor .cursor/mcp.json & .mdc frontmatter valid', Boolean(cursorMcp.mcpServers.memledger) && cursorMdc.includes('alwaysApply: true') && cursorMdc.includes('BEGIN DSH-MEMLEDGER-RULES'))
    const windsurfMcp = JSON.parse(readFileSync(join(REPO, '.windsurf', 'mcp_config.json'), 'utf-8'))
    check('Windsurf config & rules created', Boolean(windsurfMcp.mcpServers.memledger) && existsSync(join(REPO, '.windsurf', 'rules', 'memledger.md')))
    const clineMcp = JSON.parse(readFileSync(join(REPO, '.cline', 'mcp_settings.json'), 'utf-8'))
    check('Cline config carries disabled:false & clinerules created', clineMcp.mcpServers.memledger.disabled === false && existsSync(join(REPO, '.clinerules', 'memledger.md')))
    const opencodeCfg = JSON.parse(readFileSync(join(REPO, 'opencode.json'), 'utf-8'))
    check('OpenCode opencode.json uses type:local & command array', opencodeCfg.mcp.memledger.type === 'local' && Array.isArray(opencodeCfg.mcp.memledger.command) && opencodeCfg.mcp.memledger.enabled === true)
    const geminiCfg = JSON.parse(readFileSync(join(REPO, '.gemini', 'settings.json'), 'utf-8'))
    const geminiMd = readFileSync(join(REPO, 'GEMINI.md'), 'utf-8')
    check('Gemini CLI .gemini/settings.json & GEMINI.md created', Boolean(geminiCfg.mcpServers.memledger) && geminiMd.includes('BEGIN DSH-MEMLEDGER-RULES'))
    const wbMcp = JSON.parse(readFileSync(join(REPO, '.workbuddy', 'mcp.json'), 'utf-8'))
    const wbSettings = JSON.parse(readFileSync(join(REPO, '.workbuddy', 'settings.json'), 'utf-8'))
    const wbSkill = readFileSync(join(REPO, '.workbuddy', 'skills', 'memledger', 'SKILL.md'), 'utf-8')
    check(
      'WorkBuddy .workbuddy/mcp.json, settings hooks (PostToolUse/Failure) & SKILL.md created',
      Boolean(wbMcp.mcpServers.memledger?.args?.includes('--platform=workbuddy')) &&
        wbSettings.hooks.PostToolUse.some((h) => h.hooks?.[0]?.command?.includes('--platform=workbuddy')) &&
        wbSettings.hooks.PostToolUseFailure.some((h) => h.hooks?.[0]?.command?.includes('--platform=workbuddy')) &&
        wbSkill.includes('name: memledger'),
    )

    const wbUserRule = join(LAB, 'wb-user', 'rules', 'memledger.md')
    const wbUserRes = configureWorkBuddy({
      root: REPO,
      scope: 'user',
      mode: 'core',
      mcpConfigPath: join(LAB, 'wb-user', 'mcp.json'),
      settingsPath: join(LAB, 'wb-user', 'settings.json'),
      skillPath: join(LAB, 'wb-user', 'skills', 'memledger', 'SKILL.md'),
      rulesPath: wbUserRule,
    })
    check(
      'WorkBuddy user-scope configures rules/memledger.md and trustNote cleanly',
      wbUserRes.ok === true && existsSync(wbUserRule) && wbUserRes.trustNote.includes('Trust'),
    )

    const statusAll = inspectPlatformStatus({
      root: REPO,
      claudeUserConfigPath: join(LAB, 'none-claude.json'),
      claudeUserSettingsPath: join(LAB, 'none-settings.json'),
      codexUserConfigPath: join(LAB, 'none-codex.toml'),
      cursorUserConfigPath: join(LAB, 'none-cursor.json'),
      windsurfUserConfigPath: join(LAB, 'none-windsurf.json'),
      openCodeUserConfigPath: join(LAB, 'none-opencode.json'),
      geminiUserConfigPath: join(LAB, 'none-gemini.json'),
      workbuddyUserMcpPath: join(LAB, 'none-wb.json'),
      workbuddyUserSettingsPath: join(LAB, 'none-wb-settings.json'),
      workbuddyUserSkillPath: join(LAB, 'none-wb-skill.md'),
      workbuddyUserRulesPath: join(LAB, 'none-wb-rules.md'),
    })
    check('inspectPlatformStatus detects Cursor/Windsurf/Cline/OpenCode/Gemini/WorkBuddy readiness',
      statusAll.cursor.projectMcp && statusAll.cursor.projectRules &&
      statusAll.windsurf.projectMcp && statusAll.windsurf.projectRules &&
      statusAll.cline.projectMcp && statusAll.cline.projectRules &&
      statusAll.opencode.projectMcp && statusAll.opencode.projectRules &&
      statusAll.gemini.projectMcp && statusAll.gemini.projectRules &&
      statusAll.workbuddy.projectMcp && statusAll.workbuddy.projectHook && statusAll.workbuddy.projectSkill && statusAll.workbuddy.projectRules)

    console.log('2c. Native Claude Code & Codex Plugin Marketplace Manifests:')
    const claudePlugin = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf-8'))
    const claudeMarket = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf-8'))
    const codexPlugin = JSON.parse(readFileSync(join(ROOT, '.codex-plugin', 'plugin.json'), 'utf-8'))
    const codexMcp = JSON.parse(readFileSync(join(ROOT, '.codex-plugin', 'mcp.json'), 'utf-8'))
    const codexMarket = JSON.parse(readFileSync(join(ROOT, '.agents', 'plugins', 'marketplace.json'), 'utf-8'))
    const pluginHooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf-8'))
    const skillText = readFileSync(join(ROOT, 'skills', 'memledger', 'SKILL.md'), 'utf-8')
    check('Claude plugin & marketplace names match and resolve', claudePlugin.name === 'memledger' && claudeMarket.plugins[0].name === claudePlugin.name && claudeMarket.plugins[0].source === './')
    check('Claude plugin declares hooks & CLAUDE_PLUGIN_ROOT mcpServers', claudePlugin.hooks === './hooks/hooks.json' && claudePlugin.mcpServers?.memledger?.args?.[0]?.includes('${CLAUDE_PLUGIN_ROOT}') && Array.isArray(pluginHooks.hooks.PostToolUse))
    check('Codex plugin & .agents marketplace manifests valid', codexPlugin.name === 'memledger' && codexMarket.plugins[0].name === 'memledger' && codexMcp.mcpServers.memledger.command === 'npx' && codexMcp.mcpServers.memledger.args.includes('--platform=codex'))
    check('Shared SKILL.md contains frontmatter and workflow', skillText.startsWith('---') && skillText.includes('ledger_check') && skillText.includes('ledger_add') && !skillText.includes('npx memledger '))
    const parsedDetail = parseCliArgs(['search', '--detail', '缓存'])
    check('parseCliArgs boolean flags do not swallow positional query', parsedDetail.flags.detail === true && parsedDetail.positionals[0] === '缓存')
    check('isNpxCachePath detects _npx cache & rejects normal paths', isNpxCachePath('/home/u/.npm/_npx/123/bin/memledger-mcp.js') && !isNpxCachePath('/usr/local/lib/node_modules/dsh-memledger/bin/memledger-mcp.js'))
    check('isValidProgramName rejects dot and traversal names', !isValidProgramName('.') && !isValidProgramName('..') && isValidProgramName('mem-ledger'))

    console.log('3. CLI commands (init, add --operator, check, doctor):')
    let cliOut = ''
    const addOpCode = await runCli([
      'add',
      '--root', REPO,
      '--title', 'CLI 人工权威决策',
      '--type', '决策',
      '--status', '搁置',
      '--anchor', 'src/worker.js::shutdownWorker',
      '--why', '人工明确否决该重构方向',
      '--operator',
      '--keywords', '人工否决,权威边界',
      '--json',
    ], { stdout: (s) => { cliOut += s }, stderr: () => {} })
    const addOpParsed = JSON.parse(cliOut)
    check('CLI add --operator succeeds', addOpCode === 0 && addOpParsed.ok === true, cliOut)
    const entriesAfterOp = readEntries(REPO)
    const opEntry = entriesAfterOp.find((e) => e.id === addOpParsed.entryId)
    check('CLI --operator writes authority=operator and authoredBy=operator:cli', opEntry?.authority === 'operator' && opEntry?.authoredBy === 'operator:cli')

    let checkOut = ''
    const checkCode = await runCli(['check', '--root', REPO, '--paths', 'src/worker.js', '--json'], {
      stdout: (s) => { checkOut += s },
      stderr: () => {},
    })
    const checkParsed = JSON.parse(checkOut)
    check('CLI check surfaces operator policyBoundary', checkCode === 0 && checkParsed.evidenceGate.policyBoundary.length > 0)

    console.log('4. Ledger cross-process lock & stale lock recovery:')
    const lockDir = join(REPO, 'docs', '.memledger.lock')
    mkdirSync(lockDir, { recursive: true })
    const oldTime = new Date(Date.now() - 20_000)
    utimesSync(lockDir, oldTime, oldTime)
    let lockExecuted = false
    withLedgerLock(REPO, () => {
      lockExecuted = existsSync(lockDir)
    }, { staleMs: 1000 })
    check('withLedgerLock recovers stale lock and releases afterwards', lockExecuted && !existsSync(lockDir))

    // Concurrent ledger_add calls via CLI should never collide on CL-YYYYMMDD-NN
    const binCli = join(ROOT, 'bin', 'memledger.js')
    const spawnAdd = (idx) => new Promise((res) => {
      const c = spawn(process.execPath, [
        binCli, 'add', '--root', REPO,
        '--title', `并发写入测试 ${idx}`,
        '--type', '新功能',
        '--status', '已落地',
        '--anchor', `src/concurrent_${idx}.js::fn${idx}`,
        '--why', `并发写入测试 ${idx} 不撞号`,
        '--keywords', `并发${idx},锁测试`,
        '--json',
      ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      c.stdout.on('data', (d) => { out += d.toString('utf-8') })
      c.on('close', (code) => res({ code, out }))
    })
    const [rA, rB] = await Promise.all([spawnAdd(1), spawnAdd(2)])
    const pA = JSON.parse(rA.out)
    const pB = JSON.parse(rB.out)
    check('concurrent CLI add calls both succeed without id collision', rA.code === 0 && rB.code === 0 && pA.ok && pB.ok && pA.entryId !== pB.entryId, `${pA.entryId} vs ${pB.entryId}`)

    if (failures === 0) console.log('ALL CROSS-PLATFORM CHECKS PASSED')
  } finally {
    rmSync(LAB, { recursive: true, force: true })
    rmSync(NON_LEDGER, { recursive: true, force: true })
  }
}

await main()
if (failures > 0) process.exitCode = 1
