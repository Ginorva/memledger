import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseLedgerMarkdown, formatEntryBlock, buildDecisionIndex, INDEX_BEGIN, INDEX_END, ENTRY_BEGIN, ENTRY_END, } from './markdown-parser.js';
import { anchorPathsOf, anchorStatus, deadPathsOf, symbolOf, symbolStatus } from './anchors.js';
import { Mem0Adapter } from './mem0-adapter.js';
import { validateEntry, isUnsettled, DECAY_IMMUNE_STATUSES } from './schema.js';
import { hasRequirement } from './requirements.js';
import { supersessionMap, entryKey, anchorKeyOf } from './supersede.js';
import { extraLedgerSources } from './ledger-sources.js';

const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 25;
const LOCK_MAX_RETRIES = 80;

function sleepSync(ms) {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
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
    const docsDir = join(workspaceRoot, 'docs');
    if (!existsSync(docsDir)) {
        mkdirSync(docsDir, { recursive: true });
    }
    const lockDir = join(docsDir, '.memledger.lock');
    const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : LOCK_MAX_RETRIES;
    const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : LOCK_RETRY_DELAY_MS;
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : LOCK_STALE_MS;

    let acquired = false;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
            mkdirSync(lockDir);
            try {
                writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf-8');
            } catch { /* metadata is best-effort */ }
            acquired = true;
            break;
        } catch (err) {
            if (err && err.code !== 'EEXIST') {
                throw err;
            }
            try {
                const st = statSync(lockDir);
                if (Date.now() - st.mtimeMs > staleMs) {
                    rmSync(lockDir, { recursive: true, force: true });
                    continue;
                }
            } catch {
                // lock disappeared between EEXIST and statSync; retry immediately
                continue;
            }
            if (attempt < maxRetries) {
                sleepSync(retryDelayMs);
            }
        }
    }
    if (!acquired) {
        throw new Error(`无法获取台账写锁（${lockDir}），可能有另一进程正在写入`);
    }
    try {
        return fn();
    } finally {
        try {
            rmSync(lockDir, { recursive: true, force: true });
        } catch {
            // best-effort unlock
        }
    }
}
export class LedgerManager {
    workspaceRoot;
    ledgerPath;
    extraLedgers;
    adapter;
    /** mtime snapshot of all ledger files at last reload — used for incremental refresh. */
    _lastMtimes = '';
    constructor(workspaceRoot) {
        this.workspaceRoot = workspaceRoot;
        this.ledgerPath = join(workspaceRoot, 'docs', '变更台账.md');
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
        const archivesDir = join(this.workspaceRoot, 'docs', 'archives');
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
        const archivesDir = join(this.workspaceRoot, 'docs', 'archives');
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
        this._lastMtimes = this._currentMtimes();
        return entries;
    }
    search(options) {
        // Incremental reload: skip full re-parse when no ledger file has been modified.
        const now = this._currentMtimes();
        if (now !== this._lastMtimes) this.reload();
        return this.adapter.search(options);
    }
    add(entry) {
        const val = validateEntry(entry);
        if (!val.valid) {
            return { success: false, error: val.errors.join('; ') };
        }
        return withLedgerLock(this.workspaceRoot, () => {
            if (!this.hasLedger()) {
                this.initWorkspace();
            }
            const existingPrimary = this.readPrimaryEntries();
            // Immutability guard: existing entry ids (and their authority/authoredBy)
            // cannot be modified in place; callers must append a superseding entry.
            if (existingPrimary.some((e) => e.id === entry.id)) {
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
            const currentContent = readFileSync(this.ledgerPath, 'utf-8');
            const block = formatEntryBlock(toWrite);
            let updatedContent = '';
            if (currentContent.includes(ENTRY_END)) {
                updatedContent = currentContent.replace(ENTRY_END, `${block}\n${ENTRY_END}`);
            }
            else {
                updatedContent = `${currentContent.trim()}\n\n${block}`;
            }
            writeFileSync(this.ledgerPath, updatedContent, 'utf-8');
            this._reindexUnlocked();
            return { success: true, conflictWith };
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
            const archivesDir = join(this.workspaceRoot, 'docs', 'archives');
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
                writeFileSync(archivePath, body, 'utf-8');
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
        const entries = parseLedgerMarkdown(content);
        const newIndex = buildDecisionIndex(entries);
        if (content.includes(INDEX_BEGIN) && content.includes(INDEX_END)) {
            const before = content.slice(0, content.indexOf(INDEX_BEGIN) + INDEX_BEGIN.length);
            const after = content.slice(content.indexOf(INDEX_END));
            const replaced = `${before}\n\n${newIndex}\n\n${after}`;
            writeFileSync(this.ledgerPath, replaced, 'utf-8');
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
        const docsDir = join(this.workspaceRoot, 'docs');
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
        writeFileSync(this.ledgerPath, template, 'utf-8');
        this.reload();
    }
}
