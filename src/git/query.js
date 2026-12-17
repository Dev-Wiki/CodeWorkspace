const fs = require('fs');
const path = require('path');
const {
    runGitCommand, redact, getBranchUpstream, fetchUpstreamComparison, resolveCommit, revision, defaultRemote
} = require('./command');
const {
    readWorktree, validateRepositoryRoot, resolveWorkspaceRepoEntries, selectRepositories, switchEntries,
    validateWorkspaceRepositories, validateChildPathOwnership, verifyNoGitOperation, cleanArguments
} = require('./repository');
const { inspectRepositories } = require('./parallel');

function describeUpstream(repoPath, branch, head) {
    if (!branch) return { reason: 'detached HEAD' };
    const tracking = getBranchUpstream(repoPath, branch);
    if (!tracking) return { reason: 'no upstream' };
    const { target, ahead, behind } = fetchUpstreamComparison(repoPath, head, tracking);
    const name = tracking.upstream.replace(/^refs\/remotes\//, '');
    return { name, target, ahead, behind };
}

function formatUpstream(upstream) {
    if (!upstream) return '';
    if (upstream.reason) return `N/A (${upstream.reason})`;
    const { name, ahead, behind } = upstream;
    if (ahead && behind) return `${name} diverged (ahead ${ahead}, behind ${behind})`;
    if (behind) return `${name} behind ${behind}`;
    if (ahead) return `${name} ahead ${ahead}`;
    return `${name} up to date`;
}

function repositoryStatus(entry, { fetch }) {
    const { repoPath, config, childPaths } = entry;
    if (!fs.existsSync(repoPath)) return { missing: true, matches: false };
    validateRepositoryRoot(entry);
    const { branch, head, dirtyStatus } = readWorktree(repoPath, childPaths);
    const result = { branch: branch || null, head: head || null, dirty: Boolean(dirtyStatus), matches: null };
    try {
        if (config) {
            result.expected = config.commit || config.branch;
            result.matches = false;
            if (!result.expected) throw new Error('Expected branch or commit.');
            if (!head) throw new Error('Repository has no commit.');
            result.matches = config.commit ? resolveCommit(repoPath, config.commit) === head : branch === config.branch;
        }
    } catch (err) {
        result.error = err.message;
    }
    if (fetch) {
        try {
            result.upstream = describeUpstream(repoPath, branch, head);
        } catch (err) {
            result.error = [result.error, err.message].filter(Boolean).join('\n');
        }
    }
    return result;
}

function formatStatus(entry, result, fetch) {
    let line = entry.repoName.padEnd(20);
    if (result.missing) return `${line} [MISSING]  Not cloned yet`;
    if (result.dirty !== undefined) {
        line += ` ${(result.dirty ? '[DIRTY]' : '[CLEAN]').padEnd(9)}`;
        const pin = entry.config?.commit;
        line += pin ? ` Commit: ${result.head?.slice(0, 7) || 'None'}` : ` Branch: ${result.branch || 'Detached'}`;
        if (result.matches === false) {
            line += ` (Expected: ${pin ? pin.slice(0, 7) : result.expected})`;
        }
        if (fetch) line += '  Upstream: ' + formatUpstream(result.upstream);
    }
    if (result.error) line += ` [ERROR] ${result.error}`;
    return line;
}

function statusWorkspace(workspace = null, currentDir = process.cwd(), { fetch = false, json, jobs } = {}) {
    const { root, entries, errors } = selectRepositories(workspace, currentDir);
    return inspectRepositories('status', entries, jobs, { fetch }, results => {
        const repositories = results.map((result, index) => ({
            name: entries[index].repoName, path: path.relative(root, entries[index].repoPath) || '.', ...result
        }));
        const ok = !errors.length && repositories.every(repo =>
            !repo.error && !repo.missing && (!workspace || (repo.matches && !repo.dirty)));
        if (json) {
            console.log(JSON.stringify({ environment: workspace?.name || null, root, ok, repositories, errors }, null, 2));
        } else {
            console.log(workspace ? `Checking status against environment: ${workspace.name}\n`
                : 'Scanning current directory for Git repositories...\n');
            for (const failure of errors) console.error('[ERROR] ' + failure.error);
            results.forEach((result, index) => console.log(formatStatus(entries[index], result, fetch)));
        }
        return ok || (!json && !workspace && !fetch && !errors.length);
    });
}

function localHead(entry) {
    const { repoPath } = entry;
    if (!fs.existsSync(path.join(repoPath, '.git'))) return 'Not cloned';
    validateRepositoryRoot(entry);
    const branch = runGitCommand(['branch', '--show-current'], repoPath) || 'Detached';
    const commit = runGitCommand(['log', '-1', '--no-show-signature', '--format=%h  %cs  %s', 'HEAD', '--'],
        repoPath, { offline: true });
    return `${branch}  ${commit}`;
}

function getWorkspaceLocalHeads(workspace, jobs) {
    const entries = resolveWorkspaceRepoEntries(workspace);
    return inspectRepositories('detail', entries, jobs, {}, results =>
        new Map(results.map((value, index) => [entries[index].repoName,
            value.error ? 'Unavailable (no readable local commit)' : value])));
}

function snapshotEntry(entry) {
    const { repoPath, childPaths, config } = entry;
    validateRepositoryRoot(entry);
    const state = readWorktree(repoPath, childPaths);
    if (!state.head) throw new Error('Cannot snapshot an unborn HEAD.');
    const remotes = runGitCommand(['remote'], repoPath).split('\n').filter(Boolean);
    const upstream = state.branch && getBranchUpstream(repoPath, state.branch);
    const remote = remotes.includes(upstream?.remote) ? upstream.remote
        : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
    const url = remote ? runGitCommand(['remote', 'get-url', '--', remote], repoPath) : config?.url;
    return { url: url && redact(url), commit: state.head, dirty: Boolean(state.dirtyStatus) };
}

function snapshotWorkspace(workspace, { jobs, name } = {}) {
    const { root, entries, errors } = selectRepositories(workspace);
    if (errors.length) throw new Error(errors.map(item => item.error).join('\n'));
    if (!entries.length) throw new Error(`No Git repositories in ${root}.`);
    return inspectRepositories('snapshot', entries, jobs, {}, results => {
        const repos = new Map();
        results.forEach(({ url, commit, dirty, error }, index) => {
            const { repoName, repoPath } = entries[index];
            if (error) throw new Error(`${repoName}: ${error}`);
            if (dirty) console.warn(`[WARN] ${repoName}: local changes are not included in the snapshot.`);
            if (!url) console.warn(`[WARN] ${repoName}: no clone URL, an existing worktree is required.`);
            if (repos.has(repoName)) throw new Error(`Duplicate snapshot name: ${repoName}. Use -e to select unique names.`);
            const relative = path.relative(root, repoPath).split(path.sep).join('/') || '.';
            repos.set(repoName, { path: relative, url, commit });
        });
        return { name: name || workspace?.name || path.basename(root), repos: Object.fromEntries(repos) };
    });
}

function validateTargets(workspace, entries) {
    const branches = new Set();
    for (const { repoName, config, repoPath } of entries) {
        if (!config.branch && !config.commit) throw new Error(`${repoName}: expected branch or commit.`);
        if (config.branch && !branches.has(config.branch)) {
            runGitCommand(['check-ref-format', '--branch', config.branch], workspace.workspaceRoot);
            branches.add(config.branch);
        }
        if (!fs.existsSync(repoPath) && !config.url) {
            throw new Error(`${repoName}: repository is missing and no clone URL is configured.`);
        }
    }
}

function cloneStrategy(config, options) {
    if (options.full) return 0;
    const depth = config.depth ?? (config.commit ? 0 : 1);
    if (!config.commit || !depth) return depth;
    if (options.targeted) return 'targeted';
    return process.stdin.isTTY && process.stdout.isTTY && !process.env.CI ? 'prompt' : 0;
}

// Offline by design: neither validation nor preview updates refs, the index, or hooks.
function previewWorkspace(workspace, options = {}) {
    const entries = switchEntries(workspace, options);
    validateTargets(workspace, entries);
    validateWorkspaceRepositories(entries);
    return entries.map(entry => {
        const { repoName, config, repoPath, childPaths } = entry;
        const exists = fs.existsSync(repoPath);
        const item = {
            name: repoName, path: repoPath, action: exists ? 'checkout' : 'clone',
            target: config.commit || config.branch, hooks: options.hooks === false ? 0 : config.post_hooks?.length || 0
        };
        if (!exists) {
            item.url = redact(config.url);
            const strategy = cloneStrategy(config, options);
            item.depth = typeof strategy === 'number' ? strategy : strategy === 'targeted' ? 1 : null;
            if (typeof strategy === 'string') item.strategy = strategy;
            return item;
        }
        verifyNoGitOperation(repoPath);
        const { head, branch, dirtyStatus, stagedChild } = readWorktree(repoPath, childPaths);
        if (!head) throw new Error(`${repoName}: no local HEAD.`);
        item.current = { branch: branch || null, head, dirty: Boolean(dirtyStatus) };
        if (options.dryRun && dirtyStatus) item.changes = dirtyStatus.split('\n');
        if (options.force) {
            item.cleanup = 'reset and clean';
            item.removals = runGitCommand(cleanArguments(childPaths, true), repoPath).split('\n').filter(Boolean);
        } else if (options.dryRun && dirtyStatus) {
            item.cleanup = options.stash && !stagedChild ? 'stash' : 'blocked';
        }
        const local = config.commit ? resolveCommit(repoPath, config.commit, true)
            : revision(repoPath, 'refs/heads/' + config.branch);
        if (local && local !== head) validateChildPathOwnership(entry, local);
        item.needsFetch = !local;
        if (!local) {
            const remote = defaultRemote(repoPath);
            if (!config.commit) {
                const target = revision(repoPath, `refs/remotes/${remote}/${config.branch}`);
                if (target) validateChildPathOwnership(entry, target);
            }
        } else if (!config.commit) {
            const tracking = getBranchUpstream(repoPath, config.branch, { requireAvailable: config.branch !== branch });
            if (tracking) {
                const target = revision(repoPath, tracking.upstream);
                if (target && target !== local) validateChildPathOwnership(entry, target);
                item.needsFetch = tracking.remote !== '.';
            }
        }
        return item;
    });
}

module.exports = {
    statusWorkspace, getWorkspaceLocalHeads, snapshotWorkspace, repositoryStatus, localHead,
    snapshotEntry, validateTargets, previewWorkspace, cloneStrategy
};
