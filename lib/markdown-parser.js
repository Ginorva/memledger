import { STATUS_PRIORITY, isUnsettled, normalizeScope } from './schema.js';
import { supersessionMap, entryKey } from './supersede.js';
export const ENTRY_BEGIN = '<!-- 条目:BEGIN -->';
export const ENTRY_END = '<!-- 条目:END -->';
export const INDEX_BEGIN = '<!-- 决策索引:BEGIN -->';
export const INDEX_END = '<!-- 决策索引:END -->';
const HEADING_RE = /^###\s+(CL-\d{8}-\d+)\s+·\s+(.+?)\s*$/;
const FIELD_RE = /^-\s+\*\*(.+?)\*\*：(.*?)\s*$/;
export function parseLedgerMarkdown(content) {
    const entries = [];
    const lines = content.split('\n');
    let curId = null;
    let curTitle = null;
    let curFields = {};
    let curLine = 0;
    function commitCurrent() {
        if (curId && curTitle) {
            const rawKeywords = curFields['关键词'] || '';
            const keywords = rawKeywords
                .split(/[,，;；]/)
                .map((k) => k.trim())
                .filter(Boolean);
            const rawSignals = curFields['信号'] || '';
            const signals = rawSignals
                .split(/[,，;；]/)
                .map((s) => s.trim())
                .filter(Boolean);
            let parsedScope = null;
            if (curFields['作用域']) {
                try {
                    parsedScope = normalizeScope(JSON.parse(curFields['作用域']));
                } catch {
                    const keys = curFields['作用域'].split(/[,，;；]/).map((s) => s.trim()).filter(Boolean);
                    parsedScope = keys.length > 0 ? { keys } : null;
                }
            }
            entries.push({
                id: curId,
                title: curTitle,
                date: curFields['日期'] || '',
                type: (curFields['类型'] || '修复'),
                status: (curFields['状态'] || '已落地'),
                repo: curFields['仓'] || '包装仓',
                requirement: curFields['需求'] || '',
                supersedes: curFields['取代'] || '',
                authority: curFields['权威'] || '',
                authoredBy: curFields['作者'] || '',
                authorSource: curFields['来源'] || '',
                approval: curFields['批准'] || '',
                approvedBy: curFields['批准人'] || '',
                approvedAt: curFields['批准时间'] || '',
                approvedSha256: curFields['批准哈希'] || '',
                archived: curFields['已归档'] === '是' || curFields['已归档'] === 'true',
                contract: curFields['契约'] || '',
                precondition: curFields['前置条件'] || '',
                signals,
                conflict: curFields['冲突'] === 'true' || curFields['冲突'] === '是',
                ...(curFields['冲突状态'] ? { conflictState: curFields['冲突状态'] } : {}),
                ...(curFields['失效时间'] ? { invalidAt: curFields['失效时间'] } : {}),
                ...(curFields['被取代'] ? { supersededBy: curFields['被取代'] } : {}),
                ...(curFields['适用条件']
                    ? { appliesWhen: curFields['适用条件'].split(/[,，;；]/).map((s) => s.trim()).filter(Boolean) }
                    : {}),
                ...(curFields['不适用条件']
                    ? { notWhen: curFields['不适用条件'].split(/[,，;；]/).map((s) => s.trim()).filter(Boolean) }
                    : {}),
                ...(curFields['生效时间'] ? { effectiveFrom: curFields['生效时间'] } : {}),
                ...(curFields['发生时间'] ? { occurredAt: curFields['发生时间'] } : {}),
                ...(curFields['证据级'] ? { evidenceGrade: curFields['证据级'] } : {}),
                actorKind: curFields['主体类型'] || 'unknown',
                ...(curFields['主体'] ? { actor: curFields['主体'] } : {}),
                ...(curFields['会话'] ? { sessionId: curFields['会话'] } : {}),
                ...(curFields['采纳时间'] ? { adoptedAt: curFields['采纳时间'] } : {}),
                ...(curFields['采纳域']
                    ? { adoptedScope: curFields['采纳域'].split(/[,，;；]/).map((s) => s.trim()).filter(Boolean) }
                    : {}),
                ...(curFields['链哈希'] ? { chainHash: curFields['链哈希'] } : {}),
                ...(curFields['已脱敏'] === '是' || curFields['已脱敏'] === 'true' ? { redacted: true } : {}),
                ...(parsedScope ? { scope: parsedScope } : {}),
                background: curFields['背景'] || '',
                change: curFields['改动'] || '',
                why: curFields['为什么'] || '',
                tradeoff: curFields['取舍'] || '',
                anchor: curFields['锚点'] || '',
                commit: curFields['commit'] || '',
                ...(curFields['分支'] ? { branch: curFields['分支'] } : {}),
                verify: curFields['验收'] || '',
                probe: curFields['复核命令'] || '',
                keywords,
                lineNo: curLine,
            });
        }
    }
    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const hm = HEADING_RE.exec(line);
        if (hm) {
            commitCurrent();
            curId = hm[1];
            curTitle = hm[2];
            curFields = {};
            curLine = idx + 1;
            continue;
        }
        const fm = FIELD_RE.exec(line);
        if (fm && curId) {
            curFields[fm[1].trim()] = fm[2].trim();
        }
    }
    commitCurrent();
    return entries;
}
export function formatEntryBlock(entry) {
    const kw = entry.keywords.join(', ');
    const requirementLine = entry.requirement
        ? [`- **需求**：${entry.requirement}`]
        : [];
    const supersedesLine = entry.supersedes
        ? [`- **取代**：${entry.supersedes}`]
        : [];
    // 复核命令：环境事实（会过期）条目的「怎么自己复核」——
    // 没有它，一条否定式事实就会让人「不做事」却无法自证（2026-11-19 事故）。
    const probeLine = entry.probe
        ? [`- **复核命令**：${entry.probe}`]
        : [];
    const authorityLines = [];
    if (entry.authority) authorityLines.push(`- **权威**：${entry.authority}`);
    if (entry.authoredBy) authorityLines.push(`- **作者**：${entry.authoredBy}`);
    if (entry.authorSource) authorityLines.push(`- **来源**：${entry.authorSource}`);
    if (entry.approval) authorityLines.push(`- **批准**：${entry.approval}`);
    if (entry.approvedBy) authorityLines.push(`- **批准人**：${entry.approvedBy}`);
    if (entry.approvedAt) authorityLines.push(`- **批准时间**：${entry.approvedAt}`);
    if (entry.approvedSha256) authorityLines.push(`- **批准哈希**：${entry.approvedSha256}`);
    if (entry.archived) authorityLines.push(`- **已归档**：是`);
    if (entry.contract) authorityLines.push(`- **契约**：${entry.contract}`);
    if (entry.precondition) authorityLines.push(`- **前置条件**：${entry.precondition}`);
    if (Array.isArray(entry.signals) && entry.signals.length > 0) {
        authorityLines.push(`- **信号**：${entry.signals.join(', ')}`);
    }
    if (entry.redacted) authorityLines.push(`- **已脱敏**：是`);
    if (entry.conflict) authorityLines.push(`- **冲突**：是`);
    if (entry.conflictState && entry.conflictState !== 'none') authorityLines.push(`- **冲突状态**：${entry.conflictState}`);
    if (entry.invalidAt) authorityLines.push(`- **失效时间**：${entry.invalidAt}`);
    if (entry.supersededBy) authorityLines.push(`- **被取代**：${entry.supersededBy}`);
    if (Array.isArray(entry.appliesWhen) && entry.appliesWhen.length > 0) {
        authorityLines.push(`- **适用条件**：${entry.appliesWhen.join(', ')}`);
    }
    if (Array.isArray(entry.notWhen) && entry.notWhen.length > 0) {
        authorityLines.push(`- **不适用条件**：${entry.notWhen.join(', ')}`);
    }
    if (entry.effectiveFrom) authorityLines.push(`- **生效时间**：${entry.effectiveFrom}`);
    if (entry.occurredAt) authorityLines.push(`- **发生时间**：${entry.occurredAt}`);
    if (entry.evidenceGrade) authorityLines.push(`- **证据级**：${entry.evidenceGrade}`);
    if (entry.actorKind && entry.actorKind !== 'unknown') authorityLines.push(`- **主体类型**：${entry.actorKind}`);
    if (entry.actor) authorityLines.push(`- **主体**：${entry.actor}`);
    if (entry.sessionId) authorityLines.push(`- **会话**：${entry.sessionId}`);
    if (entry.adoptedAt) authorityLines.push(`- **采纳时间**：${entry.adoptedAt}`);
    if (Array.isArray(entry.adoptedScope) && entry.adoptedScope.length > 0) {
        authorityLines.push(`- **采纳域**：${entry.adoptedScope.join(', ')}`);
    }
    if (entry.chainHash) authorityLines.push(`- **链哈希**：${entry.chainHash}`);
    if (entry.branch) authorityLines.push(`- **分支**：${entry.branch}`);
    const normScope = normalizeScope(entry.scope);
    if (normScope) authorityLines.push(`- **作用域**：${JSON.stringify(normScope)}`);
    return [
        `### ${entry.id} · ${entry.title}`,
        '',
        `- **日期**：${entry.date}`,
        `- **类型**：${entry.type}`,
        `- **状态**：${entry.status}`,
        `- **仓**：${entry.repo}`,
        ...requirementLine,
        ...supersedesLine,
        ...authorityLines,
        `- **背景**：${entry.background}`,
        `- **改动**：${entry.change}`,
        `- **为什么**：${entry.why}`,
        `- **取舍**：${entry.tradeoff || '无'}`,
        `- **锚点**：${entry.anchor}`,
        `- **commit**：${entry.commit || '无'}`,
        `- **验收**：${entry.verify || '无'}`,
        ...probeLine,
        `- **关键词**：${kw}`,
        '',
    ].join('\n');
}
export function buildDecisionIndex(entries) {
    const sorted = [...entries].sort((a, b) => {
        const pa = STATUS_PRIORITY[a.status] ?? 99;
        const pb = STATUS_PRIORITY[b.status] ?? 99;
        if (pa !== pb)
            return pa - pb;
        return (b.date || '').localeCompare(a.date || '');
    });
    const linesA = [
        '### 1.1 速查表（活跃条目，未决在前，点击直跳）',
        '',
        '| ID | 日期 | 状态 | 类型 | 标题 | 锚点 |',
        '|---|---|---|---|---|---|',
    ];
    // One question deserves one row: when a symbol was tuned several times, the
    // older landed entries are collapsed instead of re-listed. Nothing is lost —
    // section 2 keeps every entry and ledger_search still finds them.
    const supersededBy = supersessionMap(entries);
    const active = sorted.filter((e) => !supersededBy.has(entryKey(e)));
    for (const e of active) {
        const slug = `${e.id.toLowerCase()}-${e.title.toLowerCase().replace(/[\s\/:*?"<>|]+/g, '-')}`;
        linesA.push(`| [${e.id}](#${slug}) | ${e.date} | \`${e.status}\` | ${e.type} | ${e.title} | \`${e.anchor}\` |`);
    }
    const folded = sorted.filter((e) => supersededBy.has(entryKey(e)));
    if (folded.length > 0) {
        linesA.push('', `> 已被取代（折叠 ${folded.length} 条）：${folded.map((e) => `${e.id}→${supersededBy.get(entryKey(e))}`).join('、')}。历史仍在第 2 节，\`ledger_search\` 可取。`);
    }
    // 1.2 lists what is still open. An abandoned record (已废弃) is terminal
    // negative memory, not an open item, so it stays out of this list — that is
    // what lets a zombie entry actually be closed.
    const pending = sorted.filter((e) => isUnsettled(e.status));
    const linesB = [
        '',
        '### 1.2 未决清单（未做 / 搁置 / 待验证 / 已回退 · 必看为什么）',
        '',
        '| ID | 状态 | 标题 | 为什么没做 / 回退原因 | 重启条件 |',
        '|---|---|---|---|---|',
    ];
    for (const e of pending) {
        const why = e.why ? e.why.replace(/[\r\n|]/g, ' ') : '—';
        const tradeoff = e.tradeoff ? e.tradeoff.replace(/[\r\n|]/g, ' ') : '—';
        linesB.push(`| ${e.id} | \`${e.status}\` | ${e.title} | ${why} | ${tradeoff} |`);
    }
    // An empty table renders as a broken section; say "nothing open" explicitly.
    if (pending.length === 0) {
        linesB.push('| — | — | 无未决条目 | 全部条目已结案或落地 | — |');
    }
    // 1.3 需求分组 — the "table of contents" layer.
    // Only emitted once at least one entry names a requirement, so an existing
    // ledger renders byte-identically after upgrading the plugin.
    const grouped = new Map();
    for (const e of entries) {
        if (!e.requirement)
            continue;
        if (!grouped.has(e.requirement))
            grouped.set(e.requirement, []);
        grouped.get(e.requirement).push(e);
    }
    const linesC = [];
    if (grouped.size > 0) {
        const ids = [...grouped.keys()].sort((a, b) => b.localeCompare(a));
        linesC.push('', '### 1.3 按需求分组（需求 = 一条完整诉求，子项 = 落地它的台账条目）', '');
        linesC.push('| 需求 | 条目 | 未决 | 子项 |');
        linesC.push('|---|---|---|---|');
        let linked = 0;
        for (const id of ids) {
            const list = grouped.get(id);
            linked += list.length;
            const open = list.filter((e) => isUnsettled(e.status)).length;
            const items = list.map((e) => e.id).join('、');
            linesC.push(`| [${id}](./需求/${id}.md) | ${list.length} | ${open > 0 ? open : '—'} | ${items} |`);
        }
        const rest = entries.length - linked;
        if (rest > 0)
            linesC.push('', `> 另有 ${rest} 条未挂需求（历史条目；补一行 \`- **需求**：RQ-…\` 即可归入目录）。`);
    }
    return [...linesA, ...linesB, ...linesC].join('\n');
}
