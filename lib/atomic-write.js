// atomic-write.js — Crash-safe atomic file writes and Windows transient-error retry helpers.
//
// Prevents truncated/corrupted ledgers, rule files, and sidecars when a process exits
// mid-write. Uses write-to-sibling-temp + fsync + rename with bounded retry for
// transient Windows EPERM/EBUSY/EACCES sharing violations.

import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export function isTransientFsError(err) {
  return Boolean(err && typeof err.code === 'string' && TRANSIENT_FS_CODES.has(err.code))
}

export function sleepSync(ms) {
  const delay = Math.max(0, Math.floor(Number(ms) || 0))
  if (delay === 0) return
  const sab = new SharedArrayBuffer(4)
  const view = new Int32Array(sab)
  Atomics.wait(view, 0, 0, delay)
}

function makeTempPath(filePath) {
  const nonce = randomBytes(4).toString('hex')
  return `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`
}

/**
 * Rename `src` to `dst` with bounded backoff retries on Windows EPERM/EBUSY/EACCES.
 */
export function renameWithRetry(src, dst, options = {}) {
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, options.maxRetries) : 8
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? Math.max(1, options.baseDelayMs) : 15
  let lastErr = null
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      renameSync(src, dst)
      return
    } catch (err) {
      lastErr = err
      if (!isTransientFsError(err) || attempt === maxRetries) {
        throw err
      }
      sleepSync(Math.min(200, baseDelayMs * (attempt + 1)))
    }
  }
  if (lastErr) throw lastErr
}

/**
 * Atomically replace `filePath` with `content` (UTF-8 string or Buffer).
 *
 * Options:
 * - `encoding`: defaults to `'utf-8'`
 * - `backup`: when true and `filePath` exists, writes a `.bak` copy before replacing
 * - `backupPath`: optional explicit backup destination (defaults to `${filePath}.bak`)
 * - `fsync`: defaults to true (best-effort on platforms/filesystems rejecting fsync)
 * - `maxRetries`: rename retry budget for Windows transient sharing violations
 * - `baseDelayMs`: initial retry backoff delay in ms
 */
export function writeFileAtomic(filePath, content, options = {}) {
  const encoding = options.encoding || 'utf-8'
  const doFsync = options.fsync !== false
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  if (options.backup === true && existsSync(filePath)) {
    const bakPath = typeof options.backupPath === 'string' && options.backupPath
      ? options.backupPath
      : `${filePath}.bak`
    try {
      const bakDir = dirname(bakPath)
      if (!existsSync(bakDir)) mkdirSync(bakDir, { recursive: true })
      copyFileSync(filePath, bakPath)
    } catch {
      // Backup failure must not mask the primary write attempt; callers needing
      // strict pre-image durability can handle it explicitly.
    }
  }

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), encoding)
  const tmpPath = makeTempPath(filePath)
  let fd = null
  try {
    fd = openSync(tmpPath, 'w')
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
    if (doFsync) {
      try {
        fsyncSync(fd)
      } catch {
        // Some virtual/network filesystems reject fsync on regular files.
      }
    }
    closeSync(fd)
    fd = null
    renameWithRetry(tmpPath, filePath, options)
    return { ok: true, path: filePath, bytes: buf.length }
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
}
