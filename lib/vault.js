// vault.js — Workspace security policy, external vault storage resolution, and .gitignore hygiene.
//
// Enables public/open-source code repositories to store sensitive decision ledgers
// outside the git working tree (`~/.memledger/vaults/<repo>-<hash8>/` or custom
// `storageRoot`), while keeping local AST code maps and anchor checks bound to
// the code workspace.

import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { resolveLedgerConfigPath, PORTABLE_LEDGER_CONFIG_RELATIVE } from './ledger-sources.js'

const HYGIENE_BEGIN = '# BEGIN MEMLEDGER HYGIENE'
const HYGIENE_END = '# END MEMLEDGER HYGIENE'

const DEFAULT_TRANSIENT_IGNORES = [
  'docs/.memledger/',
  'docs/.memledger-stats.json',
  'docs/.memledger-ml.json',
  'docs/.memledger-hook-cache.json',
  'docs/.memledger-capture/',
  '*.memledger.enc',
]

const FULL_LEDGER_IGNORES = [
  ...DEFAULT_TRANSIENT_IGNORES,
  'docs/变更台账.md',
  'docs/变更台账.chain.jsonl',
  'docs/项目结构.md',
  'docs/记忆导出.md',
  'docs/记忆导出.jsonl',
  'docs/需求/',
  'docs/验收/',
  'docs/程序/',
  'docs/archives/',
  'docs/.memledger-runs.jsonl',
]

export function defaultExternalVaultDir(workspaceRoot) {
  const abs = resolve(workspaceRoot || process.cwd())
  const norm = abs.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const hash8 = createHash('sha256').update(norm, 'utf-8').digest('hex').slice(0, 8)
  const rawName = basename(abs).replace(/[^A-Za-z0-9_.-]/g, '_') || 'workspace'
  const baseHome = process.env.MEMLEDGER_HOME || join(homedir(), '.memledger')
  return join(baseHome, 'vaults', `${rawName}-${hash8}`)
}

export function readWorkspaceSecurityConfig(workspaceRoot) {
  const defaults = {
    storage: 'local',
    storageRoot: '',
    redactPrivateNet: false,
    strictSecretBlock: false,
    deliveryMode: '',
    review: {
      onlyHighRisk: true,
      uncoveredOnly: true,
      subagent: false,
      runner: 'auto',
      command: '',
      maxPerRun: 3,
    },
  }
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return defaults
  const cfgPath = resolveLedgerConfigPath(workspaceRoot)
  if (!cfgPath) return defaults
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf-8'))
    if (!raw || typeof raw !== 'object') return defaults
    const storage = raw.storage === 'external' ? 'external' : 'local'
    const rawRoot = typeof raw.storageRoot === 'string' ? raw.storageRoot.trim() : ''
    const resolvedStorageRoot = rawRoot
      ? (isAbsolute(rawRoot) ? resolve(rawRoot) : resolve(workspaceRoot, rawRoot))
      : (storage === 'external' ? defaultExternalVaultDir(workspaceRoot) : '')
    const rev = raw.review && typeof raw.review === 'object' ? raw.review : {}
    const maxPerRun = Number.isFinite(rev.maxPerRun) && rev.maxPerRun > 0
      ? Math.min(20, Math.floor(rev.maxPerRun))
      : defaults.review.maxPerRun
    return {
      storage: resolvedStorageRoot ? 'external' : storage,
      storageRoot: resolvedStorageRoot,
      redactPrivateNet: raw.redactPrivateNet === true,
      strictSecretBlock: raw.strictSecretBlock === true,
      deliveryMode: raw.deliveryMode === 'shadow' ? 'shadow' : (raw.deliveryMode === 'full' ? 'full' : ''),
      review: {
        onlyHighRisk: typeof rev.onlyHighRisk === 'boolean' ? rev.onlyHighRisk : defaults.review.onlyHighRisk,
        uncoveredOnly: typeof rev.uncoveredOnly === 'boolean' ? rev.uncoveredOnly : defaults.review.uncoveredOnly,
        subagent: typeof rev.subagent === 'boolean' ? rev.subagent : defaults.review.subagent,
        runner: typeof rev.runner === 'string' && rev.runner.trim() ? rev.runner.trim() : defaults.review.runner,
        command: typeof rev.command === 'string' ? rev.command.trim() : defaults.review.command,
        maxPerRun,
      },
    }
  } catch {
    return defaults
  }
}

export function readWorkspaceReviewConfig(workspaceRoot) {
  return readWorkspaceSecurityConfig(workspaceRoot).review
}

/**
 * Resolve where ledger artifacts (`docs/...`) live for `workspaceRoot`.
 * Defaults to `workspaceRoot` unless `.memledger.json` configures `storage: "external"` or `storageRoot`.
 */
export function resolveStorageRoot(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return workspaceRoot
  const cfg = readWorkspaceSecurityConfig(workspaceRoot)
  if (cfg.storage === 'external' && cfg.storageRoot) {
    return cfg.storageRoot
  }
  return workspaceRoot
}

export function configureExternalStorage(workspaceRoot, options = {}) {
  const root = resolve(workspaceRoot || process.cwd())
  const cfgPath = resolveLedgerConfigPath(root) || join(root, PORTABLE_LEDGER_CONFIG_RELATIVE)
  let current = {}
  if (existsSync(cfgPath)) {
    try {
      current = JSON.parse(readFileSync(cfgPath, 'utf-8')) || {}
    } catch {
      current = {}
    }
  }
  const mode = options.mode === 'local' ? 'local' : 'external'
  const targetStorageRoot = mode === 'external'
    ? (typeof options.storageRoot === 'string' && options.storageRoot.trim()
      ? resolve(root, options.storageRoot.trim())
      : defaultExternalVaultDir(root))
    : ''

  const next = {
    ...current,
    storage: mode,
    ...(targetStorageRoot ? { storageRoot: targetStorageRoot } : {}),
    ...(typeof options.redactPrivateNet === 'boolean' ? { redactPrivateNet: options.redactPrivateNet } : {}),
    ...(typeof options.strictSecretBlock === 'boolean' ? { strictSecretBlock: options.strictSecretBlock } : {}),
  }
  if (mode === 'local') {
    delete next.storageRoot
  }

  const migrated = []
  if (options.dryRun !== true) {
    mkdirSync(dirnameSafe(cfgPath), { recursive: true })
    writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', 'utf-8')
    if (mode === 'external' && options.migrate === true) {
      const srcDocs = join(root, 'docs')
      const dstDocs = join(targetStorageRoot, 'docs')
      if (existsSync(srcDocs)) {
        mkdirSync(dstDocs, { recursive: true })
        for (const item of [
          '变更台账.md',
          '变更台账.chain.jsonl',
          '项目结构.md',
          '记忆导出.md',
          '记忆导出.jsonl',
          '需求',
          '验收',
          '程序',
          'archives',
          '.memledger',
          '.memledger-runs.jsonl',
          '.memledger-stats.json',
          '.memledger-ml.json',
        ]) {
          const src = join(srcDocs, item)
          const dst = join(dstDocs, item)
          if (existsSync(src) && !existsSync(dst)) {
            cpSync(src, dst, { recursive: true })
            migrated.push(`docs/${item}`)
          }
        }
      }
    }
  }

  return {
    ok: true,
    root,
    configPath: cfgPath,
    storage: mode,
    storageRoot: targetStorageRoot || root,
    redactPrivateNet: next.redactPrivateNet === true,
    strictSecretBlock: next.strictSecretBlock === true,
    migrated,
  }
}

function dirnameSafe(p) {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return idx > 0 ? p.slice(0, idx) : '.'
}

export function renderGitignoreTemplate(options = {}) {
  const entries = options.ignoreLedger === true ? FULL_LEDGER_IGNORES : DEFAULT_TRANSIENT_IGNORES
  return [HYGIENE_BEGIN, ...entries, HYGIENE_END].join('\n')
}

function upsertHygieneBlock(targetPath, entries, options = {}) {
  const block = [
    HYGIENE_BEGIN,
    ...entries,
    HYGIENE_END,
  ].join('\n')

  const prev = existsSync(targetPath) ? readFileSync(targetPath, 'utf-8') : ''
  let next
  if (prev.includes(HYGIENE_BEGIN) && prev.includes(HYGIENE_END)) {
    const start = prev.indexOf(HYGIENE_BEGIN)
    const end = prev.indexOf(HYGIENE_END) + HYGIENE_END.length
    next = prev.slice(0, start) + block + prev.slice(end)
  } else {
    next = prev.trimEnd() ? `${prev.trimEnd()}\n\n${block}\n` : `${block}\n`
  }

  const changed = next !== prev
  if (changed && options.dryRun !== true) {
    mkdirSync(dirnameSafe(targetPath), { recursive: true })
    writeFileSync(targetPath, next, 'utf-8')
  }

  return {
    ok: true,
    path: targetPath,
    changed,
    ignoreLedger: options.ignoreLedger === true,
    rules: entries,
  }
}

export function ensureGitignoreHygiene(workspaceRoot, options = {}) {
  const root = resolve(workspaceRoot || process.cwd())
  const gitignorePath = join(root, '.gitignore')
  const entries = options.ignoreLedger === true ? FULL_LEDGER_IGNORES : DEFAULT_TRANSIENT_IGNORES
  return upsertHygieneBlock(gitignorePath, entries, options)
}

/**
 * Write MemLedger hygiene rules into `.git/info/exclude` (local stealth ignore)
 * without touching the shared `.gitignore` file.
 */
export function ensureGitExcludeHygiene(workspaceRoot, options = {}) {
  const root = resolve(workspaceRoot || process.cwd())
  const gitDir = join(root, '.git')
  if (!existsSync(gitDir)) {
    return {
      ok: false,
      reason: 'no-git-dir',
      path: join(gitDir, 'info', 'exclude'),
      changed: false,
      rules: [],
    }
  }
  const excludePath = join(gitDir, 'info', 'exclude')
  const entries = options.ignoreLedger === true ? FULL_LEDGER_IGNORES : DEFAULT_TRANSIENT_IGNORES
  return upsertHygieneBlock(excludePath, entries, options)
}
