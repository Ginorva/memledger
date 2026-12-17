// build-workbuddy-connector.mjs — Build a WorkBuddy Connector Marketplace bundle
// conforming to https://open.workbuddy.cn/docs/connector:
//   - connector-meta.json (MCP + Skill, no OAuth required, minWorkbuddyVersion >= 5.0.0)
//   - mcp.json            (stdio MCP via npx dsh-memledger + managed Node >= 20 runtime)
//   - icon.svg
//   - skills/memledger/SKILL.md

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

export function validateWorkBuddyConnectorDir(connectorDir) {
  const problems = []
  const metaPath = join(connectorDir, 'connector-meta.json')
  const mcpPath = join(connectorDir, 'mcp.json')
  const iconPath = join(connectorDir, 'icon.svg')
  const skillPath = join(connectorDir, 'skills', 'memledger', 'SKILL.md')

  if (!existsSync(metaPath)) {
    problems.push('missing connector-meta.json')
  } else {
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    if (!/^[a-z0-9-]+$/.test(String(meta.source || ''))) {
      problems.push('connector-meta.json source must be lowercase kebab-case')
    }
    if (!meta.name_zh || !meta.name_en || !meta.description_zh || !meta.description_en) {
      problems.push('connector-meta.json missing bilingual name/description fields')
    }
    if (!Array.isArray(meta.examples_zh) || meta.examples_zh.length === 0 || !Array.isArray(meta.examples_en) || meta.examples_en.length === 0) {
      problems.push('connector-meta.json requires non-empty examples_zh and examples_en')
    }
  }

  if (!existsSync(mcpPath)) {
    problems.push('missing mcp.json')
  } else {
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf-8'))
    const servers = mcp?.mcpServers && typeof mcp.mcpServers === 'object' ? Object.keys(mcp.mcpServers) : []
    if (servers.length !== 1) {
      problems.push(`mcp.json must declare exactly 1 server (got ${servers.length})`)
    } else {
      const srv = mcp.mcpServers[servers[0]]
      if (srv.type !== 'stdio' || srv.command !== 'npx') {
        problems.push('mcp.json server must use stdio npx launcher')
      }
      if (!srv.runtime || srv.runtime.type !== 'node') {
        problems.push('mcp.json server should declare managed Node runtime')
      }
    }
  }

  if (!existsSync(iconPath)) problems.push('missing icon.svg')
  if (!existsSync(skillPath)) problems.push('missing skills/memledger/SKILL.md')

  return { ok: problems.length === 0, problems }
}

export function buildWorkBuddyConnector(outDir, options = {}) {
  const srcRoot = options.srcRoot ? resolve(options.srcRoot) : DEFAULT_PKG_ROOT
  const destDir = resolve(outDir || join(srcRoot, 'dist', 'workbuddy-connector'))
  const pkg = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf-8'))

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  const connectorMeta = {
    name: 'MemLedger',
    name_zh: 'MemLedger 记忆台账',
    name_en: 'MemLedger',
    description: 'Spatial repo map & symbol-level change ledger to prevent duplicate work and regressions.',
    description_zh: '空间代码骨架地图与符号级变更台账：改前查重防倒车、失败自动召回与可执行契约验证。',
    description_en: 'Spatial repo map and symbol-level change ledger for pre-edit checks, failure recall, and regression prevention.',
    source: 'memledger',
    type: 'mcp',
    version: pkg.version || '0.5.0',
    minWorkbuddyVersion: '5.0.0',
    examples_zh: [
      '修改 src/auth.js 前，先用 MemLedger 检查历史决策和防倒车记录',
      '生成当前仓库的代码骨架地图，定位核心模块和导出符号',
      '把这次缓存并发修复及报错信号记入 MemLedger 台账',
    ],
    examples_en: [
      'Check MemLedger history and rollback risks before editing src/auth.js',
      'Generate a compact AST skeleton map of this repository',
      'Record this bug fix and its error signals into the MemLedger change ledger',
    ],
  }
  writeFileSync(join(destDir, 'connector-meta.json'), JSON.stringify(connectorMeta, null, 2) + '\n', 'utf-8')

  const mcpJson = {
    mcpServers: {
      memledger: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', `--package=${pkg.name || 'dsh-memledger'}`, 'memledger-mcp', '--platform=workbuddy', '--mode=core'],
        timeout: 30000,
        runtime: {
          type: 'node',
          version: '>=20.0.0',
        },
      },
    },
  }
  writeFileSync(join(destDir, 'mcp.json'), JSON.stringify(mcpJson, null, 2) + '\n', 'utf-8')

  const iconSrc = join(srcRoot, 'icon.svg')
  if (existsSync(iconSrc)) {
    cpSync(iconSrc, join(destDir, 'icon.svg'))
  }

  const skillSrc = join(srcRoot, 'skills', 'memledger', 'SKILL.md')
  if (existsSync(skillSrc)) {
    const skillDst = join(destDir, 'skills', 'memledger', 'SKILL.md')
    mkdirSync(dirname(skillDst), { recursive: true })
    cpSync(skillSrc, skillDst)
  }

  const validation = validateWorkBuddyConnectorDir(destDir)
  return {
    ok: validation.ok,
    outDir: destDir,
    problems: validation.problems,
  }
}

export function validateWorkBuddySkillDir(skillDir) {
  const problems = []
  const skillMdPath = join(skillDir, 'memledger', 'SKILL.md')
  if (!existsSync(skillMdPath)) {
    return { ok: false, problems: ['missing memledger/SKILL.md'] }
  }
  const raw = readFileSync(skillMdPath, 'utf-8')
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  if (!fmMatch) {
    problems.push('SKILL.md missing YAML frontmatter')
  } else {
    const fm = fmMatch[1]
    for (const key of ['name:', 'display_name:', 'display_name_en:', 'description:', 'description_zh:', 'description_en:', 'version:', 'author:']) {
      if (!fm.includes(key)) problems.push(`SKILL.md frontmatter missing required field: ${key.replace(':', '')}`)
    }
    const exZh = (fm.match(/examples_zh:[\s\S]*?(?=\n[a-z_]+:|$)/)?.[0].match(/^\s*-\s+/gm) ?? []).length
    const exEn = (fm.match(/examples_en:[\s\S]*?(?=\n[a-z_]+:|$)/)?.[0].match(/^\s*-\s+/gm) ?? []).length
    if (exZh > 3) problems.push(`examples_zh exceeds 3 items (${exZh})`)
    if (exEn > 3) problems.push(`examples_en exceeds 3 items (${exEn})`)
  }
  return { ok: problems.length === 0, problems }
}

export function buildWorkBuddySkill(outDir, options = {}) {
  const srcRoot = options.srcRoot ? resolve(options.srcRoot) : DEFAULT_PKG_ROOT
  const destDir = resolve(outDir || join(srcRoot, 'dist', 'workbuddy-skill'))
  rmSync(destDir, { recursive: true, force: true })
  const skillDst = join(destDir, 'memledger', 'SKILL.md')
  const skillSrc = join(srcRoot, 'skills', 'memledger', 'SKILL.md')
  if (existsSync(skillSrc)) {
    mkdirSync(dirname(skillDst), { recursive: true })
    cpSync(skillSrc, skillDst)
  }
  const validation = validateWorkBuddySkillDir(destDir)
  return {
    ok: validation.ok,
    outDir: destDir,
    problems: validation.problems,
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const outIdx = process.argv.indexOf('--out')
  const outArg = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : undefined
  const skillOnly = process.argv.includes('--skill-only')
  const res = skillOnly ? buildWorkBuddySkill(outArg) : buildWorkBuddyConnector(outArg)
  console.log(JSON.stringify(res, null, 2))
  if (!res.ok) process.exit(1)
}
