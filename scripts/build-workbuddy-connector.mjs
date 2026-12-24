// build-workbuddy-connector.mjs — Build a self-contained WorkBuddy Connector Marketplace bundle
// conforming to https://open.workbuddy.cn/docs/connector:
//   - connector-meta.json (MCP + Skill, no OAuth required, minWorkbuddyVersion >= 5.0.0)
//   - mcp.json            (self-contained stdio MCP via bundled runners/memledger-mcp.js + managed Node >= 20)
//   - runners/memledger-mcp.js, lib/, locale/, package.json
//   - icon.svg
//   - skills/memledger/SKILL.md

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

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
    // auth_mode consistency (omitted = no auth required, valid per open.workbuddy.cn/docs/connector)
    if (meta.auth_mode === 'server-side' && !meta.server_auth) {
      problems.push('connector-meta.json auth_mode="server-side" requires server_auth')
    } else if (meta.auth_mode === 'token' && !existsSync(join(connectorDir, 'token-schema.json'))) {
      problems.push('connector-meta.json auth_mode="token" requires token-schema.json')
    } else if (meta.auth_mode === undefined && meta.server_auth) {
      problems.push('connector-meta.json must not include server_auth when auth_mode is omitted')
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
      if (srv.type !== 'stdio') {
        problems.push('mcp.json server must use stdio transport')
      } else if (srv.command === 'node') {
        const entry = Array.isArray(srv.args) ? srv.args[0] : ''
        if (!entry || !existsSync(join(connectorDir, entry))) {
          problems.push(`mcp.json bundled node entry missing: ${entry || '(empty)'}`)
        }
      } else if (srv.command === 'npx') {
        const pkgArg = (Array.isArray(srv.args) ? srv.args : []).find((a) => typeof a === 'string' && !a.startsWith('-'))
        if (!pkgArg || !/@\d+\.\d+\.\d+/.test(pkgArg)) {
          problems.push(`mcp.json npx target must pin exact @version (got ${pkgArg || 'none'})`)
        }
      } else {
        problems.push(`mcp.json unsupported command: ${srv.command}`)
      }
      if (!srv.runtime || srv.runtime.type !== 'node') {
        problems.push('mcp.json server should declare managed Node runtime')
      }
    }
  }

  if (!existsSync(iconPath)) problems.push('missing icon.svg')
  if (!existsSync(skillPath)) problems.push('missing skills/memledger/SKILL.md')
  // Guard against stale/partial lib copies breaking stdio startup
  if (existsSync(join(connectorDir, 'runners', 'memledger-mcp.js'))) {
    for (const rel of ['lib/mcp-server.js', 'lib/module-graph.js', 'lib/tools/map.js']) {
      if (!existsSync(join(connectorDir, rel))) {
        problems.push(`missing bundled runtime file: ${rel}`)
      }
    }
  }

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
        command: 'node',
        args: ['runners/memledger-mcp.js', '--platform=workbuddy', '--mode=core'],
        timeout: 30000,
        runtime: {
          type: 'node',
          version: '>=20.0.0',
        },
      },
    },
  }
  writeFileSync(join(destDir, 'mcp.json'), JSON.stringify(mcpJson, null, 2) + '\n', 'utf-8')

  for (const rel of ['lib', 'locale']) {
    const src = join(srcRoot, rel)
    if (existsSync(src)) {
      cpSync(src, join(destDir, rel), { recursive: true })
    }
  }
  const mcpBinSrc = join(srcRoot, 'bin', 'memledger-mcp.js')
  if (existsSync(mcpBinSrc)) {
    const runnerDst = join(destDir, 'runners', 'memledger-mcp.js')
    mkdirSync(dirname(runnerDst), { recursive: true })
    cpSync(mcpBinSrc, runnerDst)
  }
  const minimalPkg = {
    name: pkg.name || 'dsh-memledger',
    version: pkg.version || '0.6.5',
    type: 'module',
    license: pkg.license || 'MIT',
    engines: pkg.engines || { node: '>=20' },
  }
  writeFileSync(join(destDir, 'package.json'), JSON.stringify(minimalPkg, null, 2) + '\n', 'utf-8')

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

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function collectFiles(dir, prefix = '') {
  const items = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      items.push(...collectFiles(full, rel))
    } else if (entry.isFile()) {
      items.push({ full, rel })
    }
  }
  return items
}

export function createZipFromDir(sourceDir, zipFilePath, rootPrefix = '') {
  const files = collectFiles(sourceDir, rootPrefix.replace(/^\/+|\/+$/g, ''))
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const { full, rel } of files) {
    const nameBuf = Buffer.from(rel, 'utf-8')
    const raw = readFileSync(full)
    const compressed = deflateRawSync(raw)
    const sum = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + compressed.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  mkdirSync(dirname(zipFilePath), { recursive: true })
  writeFileSync(zipFilePath, Buffer.concat([...localParts, centralBuf, eocd]))
  return zipFilePath
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const outIdx = process.argv.indexOf('--out')
  const outArg = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : undefined
  const skillOnly = process.argv.includes('--skill-only')
  const withZip = process.argv.includes('--zip')
  const res = skillOnly ? buildWorkBuddySkill(outArg) : buildWorkBuddyConnector(outArg)
  if (withZip && res.ok) {
    const pkg = JSON.parse(readFileSync(join(DEFAULT_PKG_ROOT, 'package.json'), 'utf-8'))
    const ver = pkg.version || '0.6.5'
    const zipPath = skillOnly
      ? join(DEFAULT_PKG_ROOT, 'dist', `memledger-skill-${ver}.zip`)
      : join(DEFAULT_PKG_ROOT, 'dist', `memledger-connector-${ver}.zip`)
    createZipFromDir(res.outDir, zipPath, skillOnly ? '' : 'memledger')
    res.zipPath = zipPath
  }
  console.log(JSON.stringify(res, null, 2))
  if (!res.ok) process.exit(1)
}
