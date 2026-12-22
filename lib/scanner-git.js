import { execFileSync, execSync } from 'node:child_process';

/**
 * Read the real current short commit SHA and branch name from `repoDir`.
 * Returns empty strings when `repoDir` is not a git repo (never fakes `'HEAD'`).
 */
export function currentGitMeta(repoDir) {
    if (!repoDir || typeof repoDir !== 'string') {
        return { commit: '', branch: '' };
    }
    let commit = '';
    let branch = '';
    try {
        commit = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
        }).trim();
    } catch {
        commit = '';
    }
    try {
        const rawBranch = execFileSync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
        }).trim();
        branch = rawBranch === 'HEAD' ? '' : rawBranch;
    } catch {
        branch = '';
    }
    return { commit, branch };
}

export function scanGitHistory(repoDir, maxCommits = 50) {
    try {
        const cmd = `git -C "${repoDir}" log -n ${maxCommits} --grep="fix\\|bug\\|revert\\|hotfix\\|口径\\|闸门" --format="COMMIT_START%n%H%n%as%n%s%n%b%nFILES_START" --name-only`;
        const output = execSync(cmd, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
        const blocks = output.split('COMMIT_START\n').filter((b) => b.trim().length > 0);
        const records = [];
        for (const block of blocks) {
            const [metaPart, filesPart] = block.split('FILES_START\n');
            const lines = metaPart.trim().split('\n');
            if (lines.length < 3)
                continue;
            const hash = lines[0].trim().slice(0, 8);
            const date = lines[1].trim();
            const subject = lines[2].trim();
            const body = lines.slice(3).join('\n').trim();
            const files = (filesPart || '')
                .split('\n')
                .map((f) => f.trim())
                .filter((f) => f.length > 0 && !f.startsWith('docs/'));
            records.push({
                hash,
                date,
                subject,
                body,
                files,
            });
        }
        return records;
    }
    catch (err) {
        return [];
    }
}
export function convertGitCommitsToLedger(commits, repoName = '本仓') {
    return commits.map((c, idx) => {
        const dayStr = c.date.replace(/-/g, '');
        const id = `CL-${dayStr}-${String(idx + 1).padStart(2, '0')}`;
        const isRevert = /revert|回退/i.test(c.subject);
        const status = isRevert ? '已回退' : '已落地';
        const type = isRevert ? '重构' : '修复';
        const anchor = c.files.length > 0 ? c.files[0] : '工程根目录';
        return {
            id,
            title: c.subject,
            date: c.date,
            type,
            status,
            repo: repoName,
            background: `从 Git 历史自动逆向导入。提交信息: ${c.subject}`,
            change: c.body || c.subject,
            why: isRevert ? '历史回退提交，需查明回退动因' : '历史安全/逻辑修复',
            tradeoff: '自动逆向生成，待人工或会话增补',
            anchor,
            commit: c.hash,
            verify: 'git diff',
            keywords: [type, ...c.files.slice(0, 2)],
        };
    });
}
