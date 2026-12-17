const { execFileSync, execSync } = require('child_process');

// Only redact display values. Git receives the original arguments without a shell.
function redact(value) {
    return String(value)
        .replace(/(https?:\/\/)[^/?#\s]*@/gi, '$1')
        .replace(/(ssh:\/\/[^\s/:@]+):[^\s/@]*@/gi, '$1@')
        .replace(/(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/gi, '$1')
        .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, '$1[redacted]')
        .replace(/(\b(?:[\w-]*token|password|passwd|secret|api[_-]?key)\b(?:\s*=\s*|\s+))("[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]');
}

function gitEnvironment(offline) {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    // A parent Git hook may export its own repository/index to this process.
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
        'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete env[name];
    if (offline) env.GIT_NO_LAZY_FETCH = '1';
    return env;
}

function runGitCommand(args, cwd, { allowMissing = false, offline = false } = {}) {
    try {
        const result = execFileSync('git', args, {
            cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
            env: gitEnvironment(offline), maxBuffer: 32 * 1024 * 1024
        });
        return result ? result.replace(/\r?\n$/, '') : '';
    } catch (err) {
        if (allowMissing && err.status === 1) return null;
        const command = ['git', ...args].map(value => JSON.stringify(redact(value))).join(' ');
        throw new Error(redact(
            `Command failed: ${command}\nIn directory: ${cwd}\nError: ${err.stderr || err.message}`
        ));
    }
}

function runHookCommand(command, cwd) {
    try {
        execSync(command, { cwd, env: gitEnvironment(false), stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
        // Hook output is arbitrary shell text and can include expanded secrets.
        throw new Error(`Post hook failed in ${cwd} (${err.signal || err.code || 'exit ' + err.status}).`);
    }
}

function revision(repoPath, ref) {
    return runGitCommand(['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'],
        repoPath, { allowMissing: true, offline: true });
}

function resolveCommit(repoPath, pin, allowMissing = false) {
    if (!/^[a-f\d]{4,64}$/i.test(pin)) throw new Error('Invalid commit ID.');
    // Resolve object IDs, not names that happen to look hexadecimal. A short
    // ID must select exactly one object, even when HEAD shares its prefix.
    const hash = runGitCommand(['rev-parse', '--disambiguate=' + pin.toLowerCase()], repoPath, { offline: true });
    if (!hash && allowMissing) return null;
    if (!hash || hash.includes('\n')) throw new Error(`Unknown or ambiguous commit: ${pin}`);
    if (revision(repoPath, hash) !== hash) throw new Error(`Not a commit: ${pin}`);
    return hash;
}

function defaultRemote(repoPath) {
    const remotes = runGitCommand(['remote'], repoPath).split('\n').filter(Boolean);
    if (remotes.includes('origin')) return 'origin';
    if (remotes.length === 1) return remotes[0];
    throw new Error('No unique Git remote. Configure origin or an upstream.');
}

function compareCommits(repoPath, head, target) {
    if (head === target) return { target, ahead: 0, behind: 0 };
    const [ahead, behind] = runGitCommand([
        'rev-list', '--left-right', '--count', `${head}...${target}`
    ], repoPath).split(/\s+/).map(Number);
    return { target, ahead, behind };
}

function fastForward(repoPath, target) {
    runGitCommand([
        '-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-squash',
        '--no-autostash', '--no-overwrite-ignore', '--', target
    ], repoPath);
}

function getBranchUpstream(repoPath, branch, { requireAvailable = false } = {}) {
    const [upstream, remote, remoteRef, worktree] = runGitCommand([
        'for-each-ref', '--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(worktreepath)',
        '--', `refs/heads/${branch}`
    ], repoPath).split('\t');
    if (requireAvailable && worktree) {
        throw new Error(`Branch ${branch} is checked out in another worktree: ${worktree}`);
    }
    return upstream && remote && remoteRef ? { upstream, remote, remoteRef } : null;
}

function fetchRef(repoPath, remote, ref) {
    if (remote !== '.') {
        runGitCommand(['fetch', '--no-recurse-submodules', '--no-write-fetch-head', '--', remote, ref], repoPath);
    }
}

function fetchUpstreamComparison(repoPath, head, { upstream, remote, remoteRef }) {
    fetchRef(repoPath, remote, remoteRef);
    const target = revision(repoPath, upstream);
    if (!target) throw new Error(`Missing upstream commit: ${upstream}`);
    return compareCommits(repoPath, head, target);
}

module.exports = {
    redact, runGitCommand, runHookCommand, revision, resolveCommit, compareCommits,
    fastForward, defaultRemote, getBranchUpstream, fetchRef, fetchUpstreamComparison
};
