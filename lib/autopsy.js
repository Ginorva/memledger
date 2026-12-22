// autopsy.js — Zero-config, read-only 30-second git history autopsy (v0.6.1).
//
// Solves the cold-start "empty dashboard" problem: before writing a single ledger
// entry, run `npx dsh-memledger autopsy` to surface the 3 places your own repo is
// most likely to regress — straight from git history, with zero fabricated scores.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

const REVERT_RE = /\b(revert|rollback|hotfix)\b|回退|回滚|撤销/i
const FIX_RE = /\b(fix|bug|patch|repair|crash|regression)\b|修复|修补|报错|崩溃|口径/i
const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec|specs)\/|\.(test|spec)\.[a-z0-9]+$|-smoke\.[a-z0-9]+$/i
const DOC_FILE_RE = /^docs\/|\.md$/i

function hasNearbyTest(root, relPath, allTouchedSet) {
  if (TEST_FILE_RE.test(relPath)) return true
  const ext = extname(relPath)
  const base = basename(relPath, ext)
  const dir = dirname(relPath)
  const candidates = [
    `${dir}/${base}.test${ext}`,
    `${dir}/${base}.spec${ext}`,
    `test/${base}.test${ext}`,
    `test/${base}.spec${ext}`,
    `test/${base}-smoke.mjs`,
    `tests/${base}.test${ext}`,
    `tests/test_${base}.py`,
  ]
  for (const cand of candidates) {
    if (allTouchedSet.has(cand) || existsSync(join(root, cand))) return true
  }
  return false
}

function parseGitLog(raw) {
  const commits = []
  const chunks = String(raw || '').split('\x1e')
  for (const chunk of chunks) {
    const trimmed = chunk.trim()
    if (!trimmed) continue
    const lines = trimmed.split(/\r?\n/)
    const header = lines[0] || ''
    const parts = header.split('\x1f')
    if (parts.length < 3) continue
    const hash = parts[0].trim().slice(0, 8)
    const date = parts[1].trim()
    const subject = parts.slice(2).join(' ').trim()
    const files = lines
      .slice(1)
      .map((l) => l.trim().replace(/\\/g, '/'))
      .filter((l) => l.length > 0)
    commits.push({ hash, date, subject, files })
  }
  return commits
}

/**
 * Inspect recent git history (read-only) and return concrete risk hotspots,
 * revert/rollback incidents, and high-churn files without nearby test coverage.
 */
export function runGitAutopsy(root, options = {}) {
  const days = Number.isFinite(options.days) && options.days > 0 ? Math.floor(options.days) : 90
  const maxCommits = Number.isFinite(options.maxCommits) && options.maxCommits > 0 ? Math.floor(options.maxCommits) : 300
  const topN = Number.isFinite(options.topN) && options.topN > 0 ? Math.floor(options.topN) : 5

  let raw = ''
  try {
    raw = execFileSync(
      'git',
      [
        '-C',
        root,
        'log',
        `--since=${days}.days.ago`,
        '-n',
        String(maxCommits),
        '--format=%x1e%H%x1f%as%x1f%s',
        '--name-only',
      ],
      {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      },
    )
  } catch {
    return {
      ok: false,
      isGitRepo: false,
      days,
      commitsScanned: 0,
      hotspots: [],
      reverts: [],
      untestedHotspots: [],
      message: '当前目录不是 Git 仓库或无法读取 git log（未写入任何文件）。',
    }
  }

  const commits = parseGitLog(raw)
  const fileStats = new Map()
  const reverts = []
  const allTouchedSet = new Set()

  for (const c of commits) {
    const isRevert = REVERT_RE.test(c.subject)
    const isFix = FIX_RE.test(c.subject)
    if (isRevert) {
      reverts.push({
        hash: c.hash,
        date: c.date,
        subject: c.subject,
        files: c.files.slice(0, 5),
      })
    }
    for (const file of c.files) {
      allTouchedSet.add(file)
      if (DOC_FILE_RE.test(file) || TEST_FILE_RE.test(file)) continue
      const cur = fileStats.get(file) || {
        file,
        touches: 0,
        fixes: 0,
        reverts: 0,
        lastCommit: c.hash,
        lastDate: c.date,
        lastSubject: c.subject,
      }
      cur.touches += 1
      if (isFix) cur.fixes += 1
      if (isRevert) cur.reverts += 1
      fileStats.set(file, cur)
    }
  }

  const hotspots = [...fileStats.values()]
    .filter((item) => item.touches >= 2 || item.fixes >= 1 || item.reverts >= 1)
    .sort((a, b) => {
      if (b.reverts !== a.reverts) return b.reverts - a.reverts
      if (b.fixes !== a.fixes) return b.fixes - a.fixes
      return b.touches - a.touches
    })
    .slice(0, topN)
    .map((item) => ({
      ...item,
      hasNearbyTest: hasNearbyTest(root, item.file, allTouchedSet),
    }))

  const untestedHotspots = hotspots.filter((item) => !item.hasNearbyTest && (item.touches >= 2 || item.fixes >= 1))

  const report = {
    ok: true,
    isGitRepo: true,
    days,
    commitsScanned: commits.length,
    hotspots,
    reverts: reverts.slice(0, topN),
    untestedHotspots,
    message: '',
  }
  report.message = formatAutopsyReport(report)
  return report
}

export function formatAutopsyReport(report) {
  if (!report?.ok) return report?.message || '无法生成仓库体检报告。'
  const lines = [
    `🔎 MemLedger 只读体检（最近 ${report.days} 天，扫描 ${report.commitsScanned} 个提交，零写入）`,
  ]
  if (report.commitsScanned === 0) {
    lines.push('  （该时间窗内没有提交记录，可尝试 --days 365）')
    return lines.join('\n')
  }
  lines.push('')
  lines.push('1) 高危热点（反复改动 / 修复 / 回退）：')
  if (report.hotspots.length === 0) {
    lines.push('  - 暂未发现高频反复修改的代码文件')
  } else {
    for (const h of report.hotspots) {
      const testTag = h.hasNearbyTest ? '有测试' : '⚠未见测试'
      lines.push(`  - ${h.file} · 改动 ${h.touches} 次 / 修复 ${h.fixes} 次 / 回退 ${h.reverts} 次（${testTag} · 最近 ${h.lastCommit}）`)
    }
  }
  lines.push('')
  lines.push('2) 历史倒车（revert / rollback / hotfix）：')
  if (report.reverts.length === 0) {
    lines.push('  - 最近窗口内未发现显式回退提交')
  } else {
    for (const r of report.reverts) {
      lines.push(`  - ${r.date} ${r.hash} · ${r.subject}`)
    }
  }
  lines.push('')
  lines.push('3) 建议优先兜底（改动频繁但缺对应测试）：')
  if (report.untestedHotspots.length === 0) {
    lines.push('  - 热点文件均已检测到同名/相近测试文件')
  } else {
    for (const u of report.untestedHotspots.slice(0, 3)) {
      lines.push(`  - ${u.file}（建议补一条最小契约用例）`)
    }
  }
  lines.push('')
  lines.push('下一步：执行 `npx dsh-memledger init` 接入当前工具，或用 `npx dsh-memledger receipts` 查看真实拦截账单。')
  return lines.join('\n')
}
