// build-claude-bundle.mjs — Build a Claude Code / claude.ai compliant plugin bundle
// WITHOUT a `bin/` directory (Claude Code >= 2.1.336 rejects `bin/` under `--strict`).
//
// Keeps npm's `bin/` intact for `npx dsh-memledger` while placing Claude plugin
// runners under `runners/` and rewriting `${CLAUDE_PLUGIN_ROOT}/bin/` references.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const COPY_ITEMS = [
  '.claude-plugin',
  'hooks',
  'skills',
  'lib',
  'locale',
  'README.md',
  'README.en.md',
  'LICENSE',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'icon.svg',
]

export function validateClaudeBundleDir(bundleDir) {
  const problems = []
  if (existsSync(join(bundleDir, 'bin'))) {
    problems.push('bin/ directory must not exist in Claude Code plugin distribution')
  }
  const pkgPath = join(bundleDir, 'package.json')
  if (!existsSync(pkgPath)) {
    problems.push('missing package.json')
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    if ('bin' in pkg) {
      problems.push('package.json must not declare "bin" in Claude plugin distribution')
    }
    if (Array.isArray(pkg.files) && pkg.files.includes('bin')) {
      problems.push('package.json.files must not include "bin"')
    }
  }

  const pluginJsonPath = join(bundleDir, '.claude-plugin', 'plugin.json')
  if (!existsSync(pluginJsonPath)) {
    problems.push('missing .claude-plugin/plugin.json')
  } else {
    const pluginJson = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'))
    const mcpArgs = pluginJson?.mcpServers?.memledger?.args ?? []
    for (const arg of mcpArgs) {
      if (typeof arg === 'string' && arg.includes('${CLAUDE_PLUGIN_ROOT}')) {
        if (arg.includes('/bin/')) problems.push(`plugin.json still references /bin/: ${arg}`)
        const rel = arg.replace('${CLAUDE_PLUGIN_ROOT}/', '')
        if (!existsSync(join(bundleDir, rel))) {
          problems.push(`plugin.json referenced runner missing: ${rel}`)
        }
      }
    }
  }

  const hooksPath = join(bundleDir, 'hooks', 'hooks.json')
  if (!existsSync(hooksPath)) {
    problems.push('missing hooks/hooks.json')
  } else {
    const hooksRaw = readFileSync(hooksPath, 'utf-8')
    if (hooksRaw.includes('/bin/')) {
      problems.push('hooks/hooks.json still references /bin/')
    }
    if (!existsSync(join(bundleDir, 'runners', 'memledger-hook.js'))) {
      problems.push('runners/memledger-hook.js missing')
    }
  }

  return { ok: problems.length === 0, problems }
}

export function buildClaudeBundle(outDir, options = {}) {
  const srcRoot = options.srcRoot ? resolve(options.srcRoot) : DEFAULT_PKG_ROOT
  const destDir = resolve(outDir || join(srcRoot, 'dist', 'claude-plugin'))

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  for (const rel of COPY_ITEMS) {
    const src = join(srcRoot, rel)
    if (!existsSync(src)) continue
    const dst = join(destDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { recursive: true })
  }

  // Copy CLI entrypoints into `runners/` instead of `bin/`
  const runnersDir = join(destDir, 'runners')
  mkdirSync(runnersDir, { recursive: true })
  for (const file of ['memledger.js', 'memledger-mcp.js', 'memledger-hook.js']) {
    const src = join(srcRoot, 'bin', file)
    if (existsSync(src)) {
      cpSync(src, join(runnersDir, file))
    }
  }

  // Rewrite `${CLAUDE_PLUGIN_ROOT}/bin/` -> `${CLAUDE_PLUGIN_ROOT}/runners/`
  const pluginJsonPath = join(destDir, '.claude-plugin', 'plugin.json')
  if (existsSync(pluginJsonPath)) {
    const raw = readFileSync(pluginJsonPath, 'utf-8')
    writeFileSync(pluginJsonPath, raw.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/bin\//g, '${CLAUDE_PLUGIN_ROOT}/runners/'), 'utf-8')
  }
  const hooksJsonPath = join(destDir, 'hooks', 'hooks.json')
  if (existsSync(hooksJsonPath)) {
    const raw = readFileSync(hooksJsonPath, 'utf-8')
    writeFileSync(hooksJsonPath, raw.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/bin\//g, '${CLAUDE_PLUGIN_ROOT}/runners/'), 'utf-8')
  }

  // Write sanitized package.json without `bin`
  const pkg = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf-8'))
  const { bin: _dropBin, ...restPkg } = pkg
  if (Array.isArray(restPkg.files)) {
    restPkg.files = restPkg.files.filter((f) => f !== 'bin').concat(['runners'])
  }
  writeFileSync(join(destDir, 'package.json'), JSON.stringify(restPkg, null, 2) + '\n', 'utf-8')

  const validation = validateClaudeBundleDir(destDir)
  return {
    ok: validation.ok,
    outDir: destDir,
    problems: validation.problems,
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const outIdx = process.argv.indexOf('--out')
  const outArg = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : undefined
  const res = buildClaudeBundle(outArg)
  console.log(JSON.stringify(res, null, 2))
  if (!res.ok) process.exit(1)
}
