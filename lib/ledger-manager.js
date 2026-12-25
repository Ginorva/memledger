import { existsSync, readFileSync, appendFileSync, mkdirSync, readdirSync, statSync, rmSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { parseLedgerMarkdown, formatEntryBlock, buildDecisionIndex, INDEX_BEGIN, INDEX_END, ENTRY_BEGIN, ENTRY_END, } from './markdown-parser.js';
import { anchorPathsOf, anchorStatus, deadPathsOf, symbolOf, symbolStatus } from './anchors.js';
import { Mem0Adapter } from './mem0-adapter.js';
import { isUnsettled, DECAY_IMMUNE_STATUSES } from './schema.js';
import { validateEntry } from './validator.js';
import { hasRequirement } from './requirements.js';
import { supersessionMap, entryKey, anchorKeyOf } from './supersede.js';
import { extraLedgerSources } from './ledger-sources.js';
import { canonicalEntryHash } from './entry-hash.js';
import { appendChainRecord } from './ledger-chain.js';
import { resolveStorageRoot } from './vault.js';
import { writeFileAtomic, sleepSync, isTransientFsError } from './atomic-write.js';
import { commitIdempotencyKey, releaseIdempotencyKey, reserveIdempotencyKey } from './idempotency.js';

export const PENDING_RELATIVE = join('docs', '.memledger', 'pending.jsonl');

export function pendingPathOf(workspaceRoot) {
    return join(resolveStorageRoot(workspaceRoot), PENDING_RELATIVE);
}

export function readPendingRecords(workspaceRoot) {
    if (!workspaceRoot || typeof workspaceRoot !== 'string') return [];
    const p = pendingPathOf(workspaceRoot);
    if (!existsSync(p)) return [];
    try {
        const raw = readFileSync(p, 'utf-8');
        const out = [];
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed.id === 'string') out.push(parsed);
            } catch { /* ignore malformed line */ }
        }
        return out;
    } catch {
        return [];
    }
}

function writeAllPendingRecords(workspaceRoot, records) {
    const p = pendingPathOf(workspaceRoot);
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const text = records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '');
    writeFileAtomic(p, text);
}

/**
 * Append a pending write-receipt line BEFORE writing the primary ledger.
 * Idempotent per entry id: a repeated call for the same id will not create a duplicate line.
 */
export function writePendingLine(workspaceRoot, { id, seq, ts, payloadHash }) {
    if (!workspaceRoot || typeof workspaceRoot !== 'string' || !id) return null;
    const p = pendingPathOf(workspaceRoot);
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const existing = readPendingRecords(workspaceRoot);
    if (existing.some((r) => r.id === id)) {
        return existing.find((r) => r.id === id);
    }
    const record = {
        id: String(id),
        seq: Number.isFinite(seq) ? seq : 0,
        ts: ts || new Date().toISOString(),
        payloadHash: String(payloadHash || ''),
        landed: false,
    };
    appendFileSync(p, JSON.stringify(record) + '\n', 'utf-8');
    return record;
}

function markPendingLanded(workspaceRoot, id) {
    if (!workspaceRoot || !id) return false;
    const records = readPendingRecords(workspaceRoot);
    let updated = false;
    const next = records.map((r) => {
        if (r.id === id && r.landed !== true) {
            updated = true;
            return { ...r, landed: true, landedAt: new Date().toISOString() };
        }
        return r;
    });
    if (updated) {
        writeAllPendingRecords(workspaceRoot, next);
    }
    return updated;
}

/**
 * Scan pending receipts against a fresh read-only pass of the primary ledger.
 * Marks landed=true for entries found on disk (never deleting receipt rows).
 */
export function reconcilePending(workspaceRoot) {
    const records = readPendingRecords(workspaceRoot);
    if (records.length === 0) {
        return { count: 0, ids: [], oldestTs: null, reconciled: 0 };
    }
    const ledgerPath = join(resolveStorageRoot(workspaceRoot), 'docs', '变更台账.md');
    let diskIds = new Set();
    if (existsSync(ledgerPath)) {
        try {
            const diskEntries = parseLedgerMarkdown(readFileSync(ledgerPath, 'utf-8'));
            diskIds = new Set(diskEntries.map((e) => e.id));
        } catch { /* leave diskIds empty on read error */ }
    }
    let reconciled = 0;
    let changed = false;
    const nextRecords = records.map((r) => {
        if (r.landed !== true && diskIds.has(r.id)) {
            reconciled += 1;
            changed = true;
            return { ...r, landed: true, landedAt: new Date().toISOString() };
        }
        return r;
    });
    if (changed) {
        try { writeAllPendingRecords(workspaceRoot, nextRecords); } catch { /* best-effort */ }
    }
    const open = nextRecords.filter((r) => r.landed !== true);
    let oldestTs = null;
    for (const r of open) {
        if (r.ts && (!oldestTs || r.ts < oldestTs)) oldestTs = r.ts;
    }
    return {
        count: open.length,
        ids: open.map((r) => r.id),
        oldestTs,
        reconciled,
    };
}

const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 25;
const LOCK_MAX_RETRIES = 80;

function readLockOwner(lockDir) {
    const ownerPath = join(lockDir, 'owner.json');
    if (!existsSync(ownerPath)) return null;
    try {
        return JSON.parse(readFileSync(ownerPath, 'utf-8'));
    } catch {
        return null;
    }
}

function formatLockOwnerNote(owner) {
    if (!owner || typeof owner !== 'object') return '无 owner.json 元数据（可能是残锁）';
    const parts = [];
    if (owner.pid !== undefined) parts.push(`pid=${owner.pid}`);
    if (owner.host) parts.push(`host=${owner.host}`);
    if (Number.isFinite(owner.ts)) parts.push(`age=${Math.max(0, Date.now() - owner.ts)}ms`);
    return parts.length > 0 ? parts.join(', ') : '空 owner.json';
}

/**
 * Release `lockDir` safely on Windows: rename to a unique sibling `.release.*`
 * directory before deleting so a sharing violation / CWD lock never deletes
 * `owner.json` while leaving an empty live lockDir behind.
 */
function releaseLockDir(lockDir) {
    if (!existsSync(lockDir)) return { ok: true, released: false };
    const releaseTarget = `${lockDir}.release.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
    let targetToRemove = lockDir;
    let moved = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
            renameSync(lockDir, releaseTarget);
            targetToRemove = releaseTarget;
            moved = true;
            break;
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                return { ok: true, released: false };
            }
            if (!isTransientFsError(err) || attempt === 3) {
                // Do NOT wipe owner.json if we cannot move the lock directory away.
                return {
                    ok: false,
                    released: false,
                    error: err,
                    owner: readLockOwner(lockDir),
                };
            }
            sleepSync(15 * (attempt + 1));
        }
    }
    try {
        rmSync(targetToRemove, { recursive: true, force: true });
        return { ok: true, released: true, moved };
    } catch (err) {
        // Even if deleting the moved `.release.*` dir fails on Windows, the live
        // `lockDir` path is already free for subsequent writers.
        return { ok: moved, released: moved, moved, cleanupError: err };
    }
}

/**
 * Execute `fn` under an atomic directory lock (`docs/.memledger.lock`) so
 * concurrent processes across DSH / Claude Code / Codex do not clobber each other
 * when writing or reindexing `docs/变更台账.md`.
 */
export function withLedgerLock(workspaceRoot, fn, options = {}) {
    if (!workspaceRoot || typeof workspaceRoot !== 'string') {
        return fn();
    }
    const docsDir = join(resolveStorageRoot(workspaceRoot), 'docs');
    if (!existsSync(docsDir)) {
        mkdirSync(docsDir, { recursive: true });
    }
    const lockDir = join(docsDir, '.memledger.lock');
    const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : LOCK_MAX_RETRIES;
    const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : LOCK_RETRY_DELAY_MS;
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : LOCK_STALE_MS;
    const nonce = randomBytes(4).toString('hex');

    let acquired = false;
    let lastAcquireErr = null;
    let lastStaleRemoveErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
            mkdirSync(lockDir);
            try {
                writeFileAtomic(
                    join(lockDir, 'owner.json'),
                    JSON.stringify({ pid: process.pid, ts: Date.now(), host: hostname(), nonce }),
                    { fsync: false },
                );
            } catch { /* metadata is best-effort */ }
            acquired = true;
            break;
        } catch (err) {
            lastAcquireErr = err;
            if (err && err.code !== 'EEXIST' && !isTransientFsError(err)) {
                throw err;
            }
            if (err && isTransientFsError(err)) {
                if (attempt < maxRetries) {
                    sleepSync(retryDelayMs);
                }
                continue;
            }
            let st = null;
            try {
                st = statSync(lockDir);
            } catch (statErr) {
                // Only ENOENT means the lock actually disappeared.
                if (statErr && statErr.code === 'ENOENT') {
                    continue;
                }
                lastStaleRemoveErr = statErr;
                if (attempt < maxRetries) {
                    sleepSync(retryDelayMs);
                }
                continue;
            }
            if (Date.now() - st.mtimeMs > staleMs) {
                const removed = releaseLockDir(lockDir);
                if (removed.ok) {
                    lastStaleRemoveErr = null;
                    continue;
                }
                lastStaleRemoveErr = removed.error || removed.cleanupError || null;
            }
            if (attempt < maxRetries) {
                sleepSync(retryDelayMs);
            }
        }
    }
    if (!acquired) {
        const owner = readLockOwner(lockDir);
        if (lastStaleRemoveErr) {
            throw new Error(
                `无法获取台账写锁（${lockDir}）：陈旧锁清理失败（${lastStaleRemoveErr.code || lastStaleRemoveErr.message}；${formatLockOwnerNote(owner)}）`,
            );
        }
        if (lastAcquireErr && isTransientFsError(lastAcquireErr)) {
            throw new Error(
                `无法获取台账写锁（${lockDir}）：文件系统持续返回 ${lastAcquireErr.code}（${formatLockOwnerNote(owner)}）`,
            );
        }
        throw new Error(
            `无法获取台账写锁（${lockDir}），可能存在并发写入或残锁（${formatLockOwnerNote(owner)}）`,
        );
    }
    try {
        return fn();
    } finally {
        const unlockRes = releaseLockDir(lockDir);
        if (!unlockRes.ok && typeof options.onUnlockError === 'function') {
            options.onUnlockError({
                lockDir,
                code: unlockRes.error?.code || unlockRes.cleanupError?.code || 'UNKNOWN',
                message: unlockRes.error?.message || unlockRes.cleanupError?.message || 'unlock failed',
                owner: unlockRes.owner || null,
            });
        }
    }
}
export class LedgerManager {
    workspaceRoot;
    storageRoot;
    ledgerPath;
    extraLedgers;
    adapter;
    /** mtime snapshot of all ledger files at last reload — used for incremental refresh. */
    _lastMtimes = '';
    constructor(workspaceRoot) {
        this.workspaceRoot = workspaceRoot;
        this.storageRoot = resolveStorageRoot(workspaceRoot);
        this.ledgerPath = join(this.storageRoot, 'docs', '变更台账.md');
        // 可选：一个工作区可以配置额外的台账（见 ledger-sources.js）。没有配置时
        // 这是空数组，行为与之前完全一致。
        this.extraLedgers = extraLedgerSources(workspaceRoot);
        this.adapter = new Mem0Adapter();
        this.reload();
    }
    getLedgerPath() {
        return this.ledgerPath;
    }
    /** 额外台账的来源标签（没有配置时为空数组）。 */
    getExtraLedgers() {
        return this.extraLedgers;
    }
    hasLedger() {
        return existsSync(this.ledgerPath);
    }
    /**
     * 主台账的条目 —— 写入、编号、锚点核验都只看它。
     * 额外台账属于别的仓：它们的编号规则不同（当天重排）、锚点指向别的仓的文件、
     * 引用的需求文档也在别的仓 —— 拿它们做本仓的校验只会制造假警报。
     */
    readPrimaryEntries() {
        if (!this.hasLedger())
            return [];
        const content = readFileSync(this.ledgerPath, 'utf-8');
        return parseLedgerMarkdown(content);
    }
    /**
     * 全部台账的条目（主 + archives归档 + 额外），每条带 source 标签标明来自哪本。
     * 检索用这个。
     */
    readAllEntries() {
        const out = this.readPrimaryEntries();
        // 1. 加载 archives 归档子目录
        const archivesDir = join(this.storageRoot, 'docs', 'archives');
        if (existsSync(archivesDir)) {
            const files = readdirSync(archivesDir);
            for (const file of files) {
                if (file.endsWith('.md')) {
                    try {
                        const content = readFileSync(join(archivesDir, file), 'utf-8');
                        for (const e of parseLedgerMarkdown(content)) {
                            e.source = `archives/${file}`;
                            e.archived = true;
                            out.push(e);
                        }
                    } catch (err) {
                        console.error(`无法加载归档台账 ${file}:`, err);
                    }
                }
            }
        }
        // 2. 加载额外台账（外部仓）
        for (const src of this.extraLedgers) {
            let parsed = [];
            try {
                parsed = parseLedgerMarkdown(readFileSync(src.path, 'utf-8'));
            } catch {
                continue;
            }
            for (const e of parsed) {
                e.source = src.label;
                e.sourcePath = src.rel;
                out.push(e);
            }
        }
        return out;
    }
    /**
     * Fingerprint of all ledger file mtimes — if unchanged, skip the full reload.
     * Returns a string like "1732000000000|1732000001000|..." for all source files.
     */
    _currentMtimes() {
        const mtimes = [];
        try {
            if (existsSync(this.ledgerPath)) mtimes.push(statSync(this.ledgerPath).mtimeMs);
        } catch { /* best effort */ }
        const archivesDir = join(this.storageRoot, 'docs', 'archives');
        try {
            if (existsSync(archivesDir)) {
                for (const f of readdirSync(archivesDir)) {
                    if (f.endsWith('.md')) {
                        try { mtimes.push(statSync(join(archivesDir, f)).mtimeMs); } catch { /* skip */ }
                    }
                }
            }
        } catch { /* skip */ }
        for (const src of this.extraLedgers) {
            try { mtimes.push(statSync(src.path).mtimeMs); } catch { /* skip */ }
        }
        return mtimes.join('|');
    }
    reload() {
        const entries = this.readAllEntries();
        this.adapter.loadEntries(entries);
        this._supersededKeys = supersessionMap(entries);
        this._lastMtimes = this._currentMtimes();
        return entries;
    }
    search(options) {
        // Incremental reload: skip full re-parse when no ledger file has been modified.
        const now = this._currentMtimes();
        if (now !== this._lastMtimes) this.reload();
        const opts = options?.excludeSuperseded
            ? { ...options, supersededKeys: this._supersededKeys }
            : options;
        return this.adapter.search(opts);
    }
    searchWithScope(options) {
        const now = this._currentMtimes();
        if (now !== this._lastMtimes) this.reload();
        const opts = options?.excludeSuperseded
            ? { ...options, supersededKeys: this._supersededKeys }
            : options;
        return this.adapter.searchWithMeta(opts);
    }
    _readPrimaryIdsFresh() {
        if (!existsSync(this.ledgerPath)) return new Set();
        const raw = readFileSync(this.ledgerPath, 'utf-8');
        return new Set(parseLedgerMarkdown(raw).map((e) => e.id));
    }
    add(entry, options = {}) {
        const val = validateEntry(entry);
        if (!val.valid) {
            return { success: false, error: val.errors.join('; ') };
        }
        return withLedgerLock(this.workspaceRoot, () => {
            if (!this.hasLedger()) {
                this.initWorkspace();
            }
            const existingPrimary = this.readPrimaryEntries();
            const idemKey = typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
            const idemHash = idemKey ? canonicalEntryHash(entry) : '';
            if (idemKey) {
                const existingHit = reserveIdempotencyKey(this.workspaceRoot, idemKey, idemHash, { entryId: entry.id });
                if (existingHit.status === 'replay') {
                    return {
                        success: true,
                        replayed: true,
                        id: existingHit.entryId || entry.id,
                        conflictWith: [],
                    };
                }
                if (existingHit.status === 'conflict') {
                    return {
                        success: false,
                        errorCode: 'IDEMPOTENCY_CONFLICT',
                        error: existingHit.reason,
                        existingEntryId: existingHit.existingEntryId || '',
                    };
                }
                if (existingHit.status === 'in-flight') {
                    return {
                        success: false,
                        errorCode: 'IDEMPOTENCY_IN_FLIGHT',
                        error: `幂等键 "${idemKey}" 正在写入中`,
                    };
                }
            }
            // Immutability guard: existing entry ids (and their authority/authoredBy)
            // cannot be modified in place; callers must append a superseding entry.
            if (existingPrimary.some((e) => e.id === entry.id)) {
                if (idemKey) releaseIdempotencyKey(this.workspaceRoot, idemKey);
                return { success: false, duplicateId: true, error: `条目 ${entry.id} 已落盘，不可原地修改（authority/authoredBy 不可变）` };
            }
            // Conflict guard: if a live `决策` entry shares the same anchorKey with a
            // different `why` and this entry does not explicitly supersede it, preserve
            // both and mark `conflict = true` instead of silently folding.
            let toWrite = entry;
            let conflictWith = [];
            if (entry.type === '决策' && !entry.supersedes) {
                const newAKey = anchorKeyOf(entry);
                if (newAKey) {
                    const supMap = supersessionMap(existingPrimary);
                    const liveSame = existingPrimary.filter((e) =>
                        !supMap.has(entryKey(e)) &&
                        e.type === '决策' &&
                        anchorKeyOf(e) === newAKey &&
                        String(e.why ?? '').trim() !== String(entry.why ?? '').trim()
                    );
                    if (liveSame.length > 0) {
                        conflictWith = liveSame.map((e) => e.id);
                        toWrite = { ...entry, conflict: true };
                    }
                }
            }

            // Write receipt BEFORE touching the ledger file (crash-safe & idempotent).
            const payloadHash = canonicalEntryHash(toWrite);
            writePendingLine(this.workspaceRoot, {
                id: toWrite.id,
                seq: existingPrimary.length + 1,
                ts: new Date().toISOString(),
                payloadHash,
            });

            if (typeof options.beforeLedgerWrite === 'function') {
                options.beforeLedgerWrite(toWrite);
            }

            const currentContent = readFileSync(this.ledgerPath, 'utf-8');
            const eol = currentContent.includes('\r\n') ? '\r\n' : '\n';
            const block = formatEntryBlock(toWrite);
            const blockWithEol = eol === '\r\n' ? block.replace(/\n/g, '\r\n') : block;
            let updatedContent = '';
            if (currentContent.includes(ENTRY_END)) {
                updatedContent = currentContent.replace(ENTRY_END, `${blockWithEol}${eol}${ENTRY_END}`);
            }
            else {
                updatedContent = `${currentContent.trim()}${eol}${eol}${blockWithEol}`;
            }

            let writeErr = null;
            try {
                writeFileAtomic(this.ledgerPath, updatedContent, { backup: true });
            } catch (err) {
                writeErr = err;
            }

            // Independent read-back verification (never trusts in-memory cache).
            let landedOnDisk = false;
            if (!writeErr) {
                try {
                    const freshIds = this._readPrimaryIdsFresh();
                    landedOnDisk = freshIds.has(toWrite.id);
                } catch {
                    landedOnDisk = false;
                }
            }
            if (!landedOnDisk) {
                if (idemKey) releaseIdempotencyKey(this.workspaceRoot, idemKey);
                return {
                    success: false,
                    errorCode: 'WRITE_NOT_LANDED',
                    error: 'WRITE_NOT_LANDED',
                    id: toWrite.id,
                    ledgerPath: this.ledgerPath,
                    detail: writeErr ? writeErr.message : 'read-back missing entry id',
                };
            }

            try {
                this._reindexUnlocked();
            } catch (err) {
                writeErr = err;
            }
            let verifiedAfterReindex = false;
            try {
                verifiedAfterReindex = !writeErr && this._readPrimaryIdsFresh().has(toWrite.id);
            } catch {
                verifiedAfterReindex = false;
            }
            if (!verifiedAfterReindex) {
                if (idemKey) releaseIdempotencyKey(this.workspaceRoot, idemKey);
                return {
                    success: false,
                    errorCode: 'WRITE_NOT_LANDED',
                    error: 'WRITE_NOT_LANDED',
                    id: toWrite.id,
                    ledgerPath: this.ledgerPath,
                    detail: writeErr ? writeErr.message : 'post-reindex read-back missing entry id',
                };
            }

            markPendingLanded(this.workspaceRoot, toWrite.id);
            if (idemKey) {
                commitIdempotencyKey(this.workspaceRoot, idemKey, toWrite.id, idemHash);
            }
            try {
                appendChainRecord(this.workspaceRoot, toWrite);
            } catch { /* best-effort sidecar chain append */ }
            return { success: true, conflictWith };
        });
    }
    /**
     * Persist `adoptedAt` / `adoptedScope` back onto an entry under lock without
     * altering content fields so `approvedSha256` remains unchanged (12-10 #3).
     */
    markEntryAdopted(entryId, adoptedScope = []) {
        if (!entryId || !this.hasLedger()) return { ok: false, reason: 'no-ledger' };
        return withLedgerLock(this.workspaceRoot, () => {
            const raw = readFileSync(this.ledgerPath, 'utf-8');
            const entries = parseLedgerMarkdown(raw);
            const idx = entries.findIndex((e) => e.id === entryId);
            if (idx === -1) return { ok: false, reason: 'not-found' };
            const target = entries[idx];
            const adoptedAt = target.adoptedAt || new Date().toISOString();
            const scopeList = Array.isArray(adoptedScope) ? adoptedScope.map(String).filter(Boolean) : [];
            const existingScope = Array.isArray(target.adoptedScope) ? target.adoptedScope : [];
            const mergedScope = [...new Set([...existingScope, ...scopeList])];
            if (target.adoptedAt && mergedScope.length === existingScope.length) {
                return { ok: true, entryId, adoptedAt: target.adoptedAt, unchanged: true };
            }
            const updated = {
                ...target,
                adoptedAt,
                ...(mergedScope.length > 0 ? { adoptedScope: mergedScope } : {}),
            };
            const eol = raw.includes('\r\n') ? '\r\n' : '\n';
            const lines = raw.split(/\r?\n/);
            const headingRe = /^###\s+(CL-\d{8}-\d+)\s+·\s+(.+?)\s*$/;
            let startIdx = -1;
            let endIdx = lines.length;
            for (let i = 0; i < lines.length; i += 1) {
                const m = headingRe.exec(lines[i]);
                if (!m) continue;
                if (m[1] === entryId) startIdx = i;
                else if (startIdx !== -1) { endIdx = i; break; }
            }
            if (startIdx === -1) return { ok: false, reason: 'block-not-found' };
            if (endIdx === lines.length) {
                const endMarkerIdx = lines.findIndex((l, i) => i > startIdx && l.trim() === ENTRY_END);
                if (endMarkerIdx !== -1) endIdx = endMarkerIdx;
            }
            const rendered = formatEntryBlock(updated).trimEnd();
            const renderedWithEol = eol === '\r\n' ? rendered.replace(/\n/g, '\r\n') : rendered;
            const before = lines.slice(0, startIdx).join(eol).replace(/(?:\r?\n)+$/, '');
            const after = lines.slice(endIdx).join(eol).replace(/^(?:\r?\n)+/, '');
            const middle = before ? `${before}${eol}${eol}${renderedWithEol}` : renderedWithEol;
            const nextRaw = after ? `${middle}${eol}${eol}${after}` : `${middle}${eol}`;
            writeFileAtomic(this.ledgerPath, nextRaw, { backup: true });
            this._reindexUnlocked();
            return { ok: true, entryId, adoptedAt };
        });
    }
    /**
     * Archive older settled/superseded entries from primary ledger into
     * `docs/archives/YYYY-MM.md` to bound context size while preserving
     * full searchability via `readAllEntries()`.
     * Never archives live negative-memory (`搁置`/`已回退`) or live `operator` entries.
     */
    archiveOldEntries(options = {}) {
        if (!this.hasLedger()) {
            return { ok: true, archived: 0, remaining: 0, files: [] };
        }
        const keepRecent = Number.isFinite(options.keepRecent) ? Math.max(0, options.keepRecent) : 50;
        const olderThanDays = Number.isFinite(options.olderThanDays) ? Math.max(0, options.olderThanDays) : 90;
        const dryRun = options.dryRun === true;
        const nowMs = Date.now();
        return withLedgerLock(this.workspaceRoot, () => {
            const primary = this.readPrimaryEntries();
            if (primary.length <= keepRecent) {
                return { ok: true, archived: 0, remaining: primary.length, files: [] };
            }
            const supMap = supersessionMap(primary);
            const cutoffIdx = primary.length - keepRecent;
            const toArchive = [];
            const toKeep = [];
            for (let i = 0; i < primary.length; i += 1) {
                const e = primary[i];
                const isSuperseded = supMap.has(entryKey(e));
                const isImmune = !isSuperseded && (
                    DECAY_IMMUNE_STATUSES.has(e.status) ||
                    e.authority === 'operator' ||
                    e.approval === 'rejected' ||
                    isUnsettled(e.status)
                );
                const ageDays = e.date ? (nowMs - new Date(e.date).getTime()) / 86400000 : 0;
                const eligible = i < cutoffIdx && !isImmune && (e.status === '已落地' || e.status === '已废弃' || isSuperseded) && ageDays >= olderThanDays;
                if (eligible) {
                    toArchive.push({ ...e, archived: true });
                } else {
                    toKeep.push(e);
                }
            }
            if (toArchive.length === 0 || dryRun) {
                return { ok: true, archived: toArchive.length, remaining: toKeep.length, files: [] };
            }
            const archivesDir = join(this.storageRoot, 'docs', 'archives');
            if (!existsSync(archivesDir)) {
                mkdirSync(archivesDir, { recursive: true });
            }
            const byMonth = new Map();
            for (const e of toArchive) {
                const month = /^\d{4}-\d{2}/.test(e.date || '') ? e.date.slice(0, 7) : 'legacy';
                if (!byMonth.has(month)) byMonth.set(month, []);
                byMonth.get(month).push(e);
            }
            const writtenFiles = [];
            for (const [month, list] of byMonth.entries()) {
                const archivePath = join(archivesDir, `${month}.md`);
                let existing = [];
                if (existsSync(archivePath)) {
                    existing = parseLedgerMarkdown(readFileSync(archivePath, 'utf-8'));
                }
                const existingIds = new Set(existing.map((item) => item.id));
                const merged = [...existing, ...list.filter((item) => !existingIds.has(item.id))];
                const body = [
                    `# 项目变更台账归档 (${month})`,
                    '',
                    `> 由 MemLedger 自动归档（append-only）。检索工具 \`ledger_search\` 会自动聚合本目录。`,
                    '',
                    ENTRY_BEGIN,
                    '',
                    merged.map(formatEntryBlock).join('\n'),
                    '',
                    ENTRY_END,
                    '',
                ].join('\n');
                writeFileAtomic(archivePath, body, { backup: true });
                writtenFiles.push(`docs/archives/${month}.md`);
            }
            this.initWorkspace(toKeep);
            this._reindexUnlocked();
            return { ok: true, archived: toArchive.length, remaining: toKeep.length, files: writtenFiles };
        });
    }
    _reindexUnlocked() {
        if (!this.hasLedger())
            return;
        const content = readFileSync(this.ledgerPath, 'utf-8');
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        const entries = parseLedgerMarkdown(content);
        const newIndex = buildDecisionIndex(entries);
        const indexWithEol = eol === '\r\n' ? newIndex.replace(/\n/g, '\r\n') : newIndex;
        if (content.includes(INDEX_BEGIN) && content.includes(INDEX_END)) {
            const before = content.slice(0, content.indexOf(INDEX_BEGIN) + INDEX_BEGIN.length);
            const after = content.slice(content.indexOf(INDEX_END));
            const replaced = `${before}${eol}${eol}${indexWithEol}${eol}${eol}${after}`;
            writeFileAtomic(this.ledgerPath, replaced, { backup: true });
        }
        // 索引重建只针对主台账，但检索索引要装上全部（主 + 额外）。
        this.adapter.loadEntries(this.readAllEntries());
    }
    reindex() {
        if (!this.hasLedger())
            return;
        return withLedgerLock(this.workspaceRoot, () => this._reindexUnlocked());
    }
    verify() {
        const entries = this.readPrimaryEntries();
        const result = {
            ok: true,
            fails: [],
            warns: [],
            oks: [],
            unknown: [],
            superseded: [],
            /** AST-level symbol checks: file exists but symbol may be gone. */
            symbolWarns: [],
        };
        // A superseded entry describes code that a later entry already replaced.
        // Its anchor may be gone on purpose, so checking it would manufacture
        // exactly the false alarm the ledger exists to prevent. The live tip of
        // each chain is still checked.
        const supersededBy = supersessionMap(entries);
        for (const e of entries) {
            // The requirement link is checked for every entry, landed or not: a
            // dangling link means the "directory" points at a file that is gone.
            if (e.requirement && !hasRequirement(this.workspaceRoot, e.requirement)) {
                result.warns.push(`[${e.id}] 引用的需求不存在: ${e.requirement}`);
            }
            if (supersededBy.has(entryKey(e))) {
                result.superseded.push(`[${e.id}] 已被 ${supersededBy.get(entryKey(e))} 取代，不核验`);
                continue;
            }
            if (e.status !== '已落地') {
                // Unfinished entries rot silently today: their anchor can vanish
                // while verify only looked at landed ones. Warn instead of fail —
                // an abandoned pending entry is not a regression, but it is no
                // longer "waiting for verification" either.
                // 已废弃 is exempt: the record was closed because the subject is
                // gone, so a dead anchor is the expected state, not a to-do.
                if (isUnsettled(e.status)) {
                    const pendingPaths = anchorPathsOf(e.anchor);
                    if (pendingPaths.length > 0 && anchorStatus(this.workspaceRoot, pendingPaths) === 'dead') {
                        result.warns.push(`[${e.id}] 状态为「${e.status}」，但锚点已不存在: ${pendingPaths[0]}（该待办可能已失效，考虑结案）`);
                    }
                }
                continue;
            }
            if (!e.anchor || e.anchor === '无' || e.anchor === '工程根目录')
                continue;
            const paths = anchorPathsOf(e.anchor);
            if (paths.length === 0)
                continue;
            const status = anchorStatus(this.workspaceRoot, paths);
            if (status === 'alive') {
                result.oks.push(`[${e.id}] 锚点文件存活: ${paths[0]}`);
                // AST-level symbol check: file exists, but does the named symbol?
                const sym = symbolOf(e.anchor);
                if (sym) {
                    const symStat = symbolStatus(this.workspaceRoot, paths[0], sym);
                    if (symStat === 'missing') {
                        result.symbolWarns.push(
                            `[${e.id}] 文件 ${paths[0]} 存在，但符号 \`${sym}\` 未找到定义（可能已被重命名或删除）`
                        );
                    }
                }
            }
            else if (status === 'dead') {
                // Name only the paths that actually left this repository: an entry
                // may also anchor a file in a sibling repo, and blaming that one
                // would be a false alarm.
                const gone = deadPathsOf(this.workspaceRoot, paths);
                result.fails.push(`[${e.id}] 锚点文件已不存在: ${gone.join('、')}（疑似被迭代改没）`);
                result.ok = false;
            }
            else {
                // No path and no top directory here means the anchor points into a
                // sibling repository (wrapper vs engine). Saying "missing" would
                // fire on every run, so it is reported as unverifiable instead.
                result.unknown.push(`[${e.id}] 锚点不在本仓，无法核验: ${paths[0]}`);
            }
        }
        return result;
    }
    initWorkspace(initialEntries = []) {
        const docsDir = join(this.storageRoot, 'docs');
        if (!existsSync(docsDir)) {
            mkdirSync(docsDir, { recursive: true });
        }
        const indexSection = buildDecisionIndex(initialEntries);
        const entryBlocks = initialEntries.map(formatEntryBlock).join('\n');
        const template = [
            '# 项目变更台账（append-only）',
            '',
            '> 由 MemLedger 自动维护。这份文档是「为什么」的答案库。',
            '> 本文件只追加不删改 —— 历史条目即使被推翻，也改成新状态并说明原因，不许删。',
            '',
            '---',
            '',
            '## 1. 决策索引（自动生成）',
            '',
            INDEX_BEGIN,
            '',
            indexSection,
            '',
            INDEX_END,
            '',
            '---',
            '',
            '## 2. 变更条目（只追加）',
            '',
            ENTRY_BEGIN,
            '',
            entryBlocks,
            '',
            ENTRY_END,
            '',
        ].join('\n');
        writeFileAtomic(this.ledgerPath, template, { backup: existsSync(this.ledgerPath) });
        this.reload();
    }
}
