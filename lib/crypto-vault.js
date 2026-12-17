// crypto-vault.js — Zero-dependency AES-256-GCM encrypted snapshot export & restore.
//
// Keeps the live workspace ledger plain-text for Git/agent/human auditability while
// providing authenticated encrypted bundles (`*.memledger.enc`) for cold backup or
// cross-machine transfer.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { resolveStorageRoot } from './vault.js'

const FORMAT_VERSION = 'memledger-vault-v1'
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1

function collectFilesRecursively(baseDir, relPrefix, out) {
  if (!existsSync(baseDir)) return
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const full = join(baseDir, entry.name)
    const rel = `${relPrefix}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === '.memledger-capture' || entry.name === '.memledger.lock') continue
      collectFilesRecursively(full, rel, out)
    } else if (entry.isFile()) {
      out.push({ rel, abs: full })
    }
  }
}

export function collectVaultFiles(workspaceRoot, options = {}) {
  const storageRoot = resolveStorageRoot(workspaceRoot)
  const docsDir = join(storageRoot, 'docs')
  if (!existsSync(docsDir)) return []

  const candidates = []
  const singleFiles = [
    '变更台账.md',
    '变更台账.chain.jsonl',
    '项目结构.md',
    '记忆导出.md',
    '记忆导出.jsonl',
    '.memledger-runs.jsonl',
    '.memledger-stats.json',
    '.memledger-ml.json',
  ]
  for (const f of singleFiles) {
    const abs = join(docsDir, f)
    if (existsSync(abs) && statSync(abs).isFile()) {
      candidates.push({ rel: `docs/${f}`, abs })
    }
  }
  const dirs = ['需求', '.memledger']
  if (options.includeSuites !== false) dirs.push('验收', '程序')
  if (options.includeArchives !== false) dirs.push('archives')
  for (const d of dirs) {
    collectFilesRecursively(join(docsDir, d), `docs/${d}`, candidates)
  }

  return candidates.map(({ rel, abs }) => ({
    path: rel.replace(/\\/g, '/'),
    content: readFileSync(abs, 'utf-8'),
  }))
}

export function encryptVaultBundle(workspaceRoot, options = {}) {
  const passphrase = String(options.passphrase ?? process.env.MEMLEDGER_PASSPHRASE ?? '')
  if (passphrase.length < 6) {
    return { ok: false, message: '加密口令至少需要 6 个字符（可通过 --passphrase 或 MEMLEDGER_PASSPHRASE 提供）。' }
  }
  const root = resolve(workspaceRoot || process.cwd())
  const files = collectVaultFiles(root, options)
  if (files.length === 0) {
    return { ok: false, message: `未找到可导出的台账文件（root=${root}）。` }
  }

  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(passphrase, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  const cipher = createCipheriv('aes-256-gcm', key, iv)

  const plaintext = JSON.stringify({
    format: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    sourceRoot: root,
    files,
  })
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()

  const envelope = {
    format: FORMAT_VERSION,
    kdf: 'scrypt',
    kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
    cipher: 'aes-256-gcm',
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    fileCount: files.length,
    exportedAt: new Date().toISOString(),
    ciphertext: encrypted.toString('base64'),
  }

  const outPath = resolve(options.outPath || join(root, 'memledger-backup.memledger.enc'))
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(envelope, null, 2) + '\n', 'utf-8')

  return {
    ok: true,
    outPath,
    fileCount: files.length,
    files: files.map((f) => f.path),
    message: `🔐 已加密导出 ${files.length} 个台账文件到 ${outPath}（AES-256-GCM）。`,
  }
}

export function decryptVaultBundle(bundlePath, options = {}) {
  const passphrase = String(options.passphrase ?? process.env.MEMLEDGER_PASSPHRASE ?? '')
  if (passphrase.length === 0) {
    return { ok: false, message: '缺少解密口令（请传 --passphrase 或设置 MEMLEDGER_PASSPHRASE）。' }
  }
  const absBundle = resolve(bundlePath)
  if (!existsSync(absBundle)) {
    return { ok: false, message: `加密包不存在：${absBundle}` }
  }

  let envelope
  try {
    envelope = JSON.parse(readFileSync(absBundle, 'utf-8'))
  } catch (err) {
    return { ok: false, message: `加密包格式损坏：${err instanceof Error ? err.message : String(err)}` }
  }
  if (envelope?.format !== FORMAT_VERSION || envelope?.cipher !== 'aes-256-gcm') {
    return { ok: false, message: `不支持的加密包格式：${envelope?.format || 'unknown'}` }
  }

  let payload
  try {
    const salt = Buffer.from(envelope.salt, 'hex')
    const iv = Buffer.from(envelope.iv, 'hex')
    const tag = Buffer.from(envelope.tag, 'hex')
    const { N = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P } = envelope.kdfParams || {}
    const key = scryptSync(passphrase, salt, 32, { N, r, p })
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf-8')
    payload = JSON.parse(decrypted)
  } catch {
    return { ok: false, message: '解密失败：口令错误或加密包已被篡改（GCM 校验未通过）。' }
  }

  const files = Array.isArray(payload?.files) ? payload.files : []
  if (options.dryRun === true || !options.targetRoot) {
    return {
      ok: true,
      dryRun: true,
      exportedAt: payload.exportedAt || envelope.exportedAt,
      fileCount: files.length,
      files: files.map((f) => f.path),
      message: `🔓 解密校验通过（共 ${files.length} 个文件，dry-run 未写入磁盘）。`,
    }
  }

  const storageRoot = resolveStorageRoot(resolve(options.targetRoot))
  const primaryTarget = join(storageRoot, 'docs', '变更台账.md')
  if (existsSync(primaryTarget) && options.overwrite !== true) {
    return {
      ok: false,
      refused: true,
      message: `目标目录已存在台账 ${primaryTarget}；为防误覆盖，请显式传 --force 覆盖恢复。`,
    }
  }

  const restored = []
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue
    const cleanRel = f.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanRel.startsWith('docs/') || cleanRel.includes('..')) continue
    const dst = resolve(storageRoot, cleanRel)
    const relCheck = relative(storageRoot, dst)
    if (relCheck.startsWith('..') || isAbsolutePath(relCheck)) continue
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, f.content, 'utf-8')
    restored.push(cleanRel)
  }

  return {
    ok: true,
    targetRoot: storageRoot,
    restoredCount: restored.length,
    files: restored,
    message: `🔓 已解密恢复 ${restored.length} 个文件到 ${storageRoot}。`,
  }
}

function isAbsolutePath(p) {
  return p.startsWith('/') || /^[A-Za-z]:/.test(p)
}
