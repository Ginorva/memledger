// schema.js — pure data definitions: enums, constants, weights.
//
// validateEntry was moved to validator.js to break the schema.js → fact-claims.js
// dependency. schema.js is now a leaf module with no business-logic imports.
// The validateEntry re-export preserves backward compatibility.

export const REQUIRED_FIELDS = [
    '日期',
    '类型',
    '状态',
    '仓',
    '背景',
    '改动',
    '为什么',
    '取舍',
    '锚点',
    'commit',
    '验收',
    '关键词',
];
export const VALID_STATUSES = new Set([
    '已落地',
    '进行中',
    '待验证',
    '搁置',
    '未做',
    '已回退',
    '已废弃',
]);
export const VALID_TYPES = new Set([
    '修复',
    '新功能',
    '重构',
    '口径',
    '部署',
    '决策',
    '埋点',
    '演练',
    '文档',
    // 环境事实：会过期（这台机有没有凭据 / 某服务现在能不能连 / 某张表停在哪天）。
    // 与「决策」分开，是因为它的**读法**不同：决策长期有效，事实是快照 ——
    // 混在一起就会让「日期最新的错事实」自动赢（2026-11-19 事故）。
    '事实',
]);
export const NEEDS_WHY_STATUSES = new Set([
    '搁置',
    '未做',
    '已回退',
    '已废弃',
    '待验证',
]);
export const STATUS_PRIORITY = {
    未做: 0,
    搁置: 1,
    待验证: 2,
    已回退: 3,
    已废弃: 4,
    进行中: 5,
    已落地: 6,
};

/**
 * Status relevance weight for scoring.
 * Higher = more important to surface in ledger_check results.
 * 搁置/已回退 are the anti-rollback core — always surface them.
 */
export const STATUS_WEIGHT = {
    '搁置':   1.0,
    '已回退': 1.0,
    '已废弃': 0.9,
    '进行中': 0.8,
    '待验证': 0.7,
    '未做':   0.6,
    '已落地': 0.3,
};

/**
 * Statuses whose weight is immune to time decay.
 * These represent negative memory — "why we didn't do it" — and must never
 * silently fade out of check results.
 */
export const DECAY_IMMUNE_STATUSES = new Set(['搁置', '已回退', '已废弃']);
export const PENDING_STATUSES = new Set([
    '未做',
    '搁置',
    '待验证',
    '已回退',
    '已废弃',
    '进行中',
]);
/**
 * Terminal "the record itself is void" statuses.
 *
 * 已废弃 means the thing being tracked no longer exists (the plugin was
 * removed, the plan was dropped outright). Such an entry stays in the ledger as
 * negative memory, but it is no longer work in progress: it must not sit in the
 * 未决清单, and a vanished anchor is the *reason* it was abandoned rather than a
 * warning worth re-reading forever.
 *
 * Deliberately narrow: 已回退 is a decision about a change, not a void record,
 * so it stays unsettled and keeps being surfaced.
 */
export const VALID_AUTHORITIES = new Set(['operator', 'agent', 'tool']);
export const AUTHORITY_RANK = {
    operator: 3,
    agent: 2,
    tool: 1,
};
export function authorityRank(authority) {
    return AUTHORITY_RANK[authority] ?? AUTHORITY_RANK.agent;
}

export const VALID_CONTRACTS = new Set([
    'guaranteed',
    'best-effort',
    'known-limitation',
    'out-of-scope',
]);

export const VALID_APPROVALS = new Set(['pending', 'approved', 'rejected']);

export const VALID_EVIDENCE_GRADES = new Set(['E0', 'E1', 'E2', 'E3', 'E4']);
export const VALID_ACTOR_KINDS = new Set(['person', 'agent', 'tool', 'unknown']);

export const VETO_STATUSES = new Set(['搁置', '已回退']);
export const REVOKED_STATUSES = new Set(['已回退', '搁置', '已废弃']);
export const VALID_CONFLICT_STATES = new Set(['none', 'pending', 'resolved']);
export const CONFIRMED_STATUSES = new Set(['已落地', '已回退', '搁置']);

export const ABANDONED_STATUSES = new Set(['已废弃']);
/** Unfinished *and still worth tracking* — pending minus abandoned. */
export function isUnsettled(status) {
    return PENDING_STATUSES.has(status) && !ABANDONED_STATUSES.has(status);
}

/**
 * Scope / policy-key confinement (arXiv 2612.07857):
 * Derived entries (supersedes/archive) inherit the intersection of parent & child scope keys.
 */
export const SCOPE_INHERITABLE = true;

export function normalizeScope(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const role = typeof raw.role === 'string' ? raw.role.trim() : '';
    const purpose = typeof raw.purpose === 'string' ? raw.purpose.trim() : '';
    const consent = typeof raw.consent === 'string' ? raw.consent.trim() : '';
    const rawKeys = Array.isArray(raw.keys) ? raw.keys : [];
    const keys = [...new Set(rawKeys.map((k) => String(k ?? '').trim()).filter(Boolean))];
    if (!role && !purpose && !consent && keys.length === 0) return null;
    const out = { keys };
    if (role) out.role = role;
    if (purpose) out.purpose = purpose;
    if (consent) out.consent = consent;
    return out;
}

export function scopeKeysOf(entry) {
    if (!entry || typeof entry !== 'object') return [];
    const keys = Array.isArray(entry.scope?.keys) ? entry.scope.keys : [];
    return [...new Set(keys.map((k) => String(k ?? '').trim()).filter(Boolean))];
}

/**
 * Check whether `entry` is visible under `ctxKeys`:
 *   - `authority === 'operator'` entries are always visible
 *   - entries with empty scope keys are unrestricted
 *   - when `ctxKeys` is omitted/empty, no scope filtering is applied (legacy default)
 */
export function scopeIntersects(entry, ctxKeys) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.authority === 'operator') return true;
    const entryKeys = scopeKeysOf(entry);
    if (entryKeys.length === 0) return true;
    if (!Array.isArray(ctxKeys) || ctxKeys.length === 0) return true;
    const allowed = new Set(ctxKeys.map((k) => String(k ?? '').trim()).filter(Boolean));
    if (allowed.size === 0) return true;
    return entryKeys.some((k) => allowed.has(k));
}

/**
 * Derive external-readable evidence grade E0..E4 (12-07 #3, misakanet scale):
 *   E4: reused across >= 2 distinct sessions/clients
 *   E3: covered by at least one passing contract suite case
 *   E2: explicitly reproduced once
 *   E1: human-approved (`approval === 'approved'`)
 *   E0: initial intake
 */
export function evidenceGradeOf(entry, ctx = {}) {
    if (!entry || typeof entry !== 'object') return 'E0';
    const sessionHits = Number(ctx.sessionHitCount ?? 0);
    if (sessionHits >= 2) return 'E4';
    if (ctx.suiteCoveredPassed === true || (ctx.approvalEval?.state === 'machine-verified' && ctx.approvalEval?.verifiedBy === 'suite')) return 'E3';
    if (entry.evidenceGrade === 'E2' || ctx.approvalEval?.state === 'machine-verified') return 'E2';
    const approved = ctx.approvalEval?.state === 'approved' || entry.approval === 'approved';
    if (approved) return 'E1';
    if (entry.evidenceGrade && VALID_EVIDENCE_GRADES.has(entry.evidenceGrade) && entry.evidenceGrade !== 'E3' && entry.evidenceGrade !== 'E4') {
        return entry.evidenceGrade;
    }
    return 'E0';
}

// Re-export validateEntry from validator.js for backward compatibility.
// All callers that import { validateEntry } from './schema.js' keep working.
export { validateEntry } from './validator.js';
