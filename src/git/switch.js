const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const {
    runGitCommand, runHookCommand, redact, revision, resolveCommit, fetchRef,
    getBranchUpstream, fetchUpstreamComparison, fastForward, defaultRemote
} = require('./command');
const {
    getRealDirtyStatus, readWorktree, switchEntries, validateRepositoryRoot,
    validateChildPathOwnership, validateWorkspaceRepositories, verifyPath, verifyNoGitOperation,
    forceCleanRepository
} = require('./repository');
const {
    WorkspaceSwitchError, captureRepositorySnapshot, directoryId, removeOwnedClone, rollbackWorkspace, beginJournal
} = require('./recovery');
const { inspectRepositories } = require('./parallel');
const { validateTargets, cloneStrategy } = require('./query');

async function cloneDepth({ config, repoName }, options) {
    const strategy = cloneStrategy(config, options);
    if (strategy !== 'prompt') return strategy;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        console.warn(`[WARNING] ${repoName} 同时指定了 commit 与 depth，历史提交可能不在浅克隆范围内。`);
        while (true) {
            const answer = await rl.question('请选择 [1] 精准浅拉取，失败后全量克隆 [2] 全量克隆 [3] 终止操作：');
            if (answer.trim() === '1') return 'targeted';
            if (answer.trim() === '2') return 0;
            if (answer.trim() === '3') throw new Error('User aborted.');
        }
    } finally {
        rl.close();
    }
}

function prepareTarget(entry, { checkRemote }) {
    const { repoPath, config: { commit, branch, url } } = entry;
    verifyPath(repoPath);
    if (!fs.existsSync(repoPath)) {
        // Do not discard local edits in other repositories if a required
        // branch for a new clone is already known to be unavailable.
        if (checkRemote && branch && url && !commit) {
            const parent = path.dirname(repoPath);
            const remote = url.startsWith('.') ? path.resolve(parent, url) : url;
            runGitCommand(['ls-remote', '--exit-code', '--heads', '--', remote, 'refs/heads/' + branch],
                fs.existsSync(parent) ? parent : process.cwd());
        }
        return { clone: true };
    }
    verifyNoGitOperation(repoPath);
    const { head: originalHead, branch: originalBranch } = entry.initial || readWorktree(repoPath, entry.childPaths);
    if (!originalHead) throw new Error('No original HEAD to restore.');
    const plan = { originalHead, originalBranch, directoryId: directoryId(repoPath) };
    if (commit) {
        plan.target = resolveCommit(repoPath, commit, true);
        if (!plan.target) {
            const remote = defaultRemote(repoPath);
            if (commit.length === 40 || commit.length === 64) fetchRef(repoPath, remote, commit);
            else {
                const shallow = runGitCommand(['rev-parse', '--is-shallow-repository'], repoPath) === 'true';
                runGitCommand(['fetch', '--no-recurse-submodules', ...(shallow ? ['--unshallow'] : []),
                    '--', remote, '+refs/heads/*:refs/remotes/' + remote + '/*'], repoPath);
            }
            plan.target = resolveCommit(repoPath, commit);
        }
    } else {
        const local = originalBranch === branch ? originalHead : revision(repoPath, 'refs/heads/' + branch);
        if (local) {
            plan.local = local;
            plan.target = local;
            const tracking = getBranchUpstream(repoPath, branch, { requireAvailable: originalBranch !== branch });
            if (tracking) {
                const { target, ahead, behind } = fetchUpstreamComparison(repoPath, local, tracking);
                if (ahead && behind) throw new Error(`Branch ${branch} and its upstream have diverged.`);
                if (behind) {
                    plan.target = target;
                    validateChildPathOwnership(entry, local);
                }
            } else {
                plan.noUpstream = true;
            }
        } else {
            const remote = defaultRemote(repoPath);
            const remoteBranch = `refs/remotes/${remote}/${branch}`;
            fetchRef(repoPath, remote, `+refs/heads/${branch}:${remoteBranch}`);
            plan.remote = remote;
            plan.target = revision(repoPath, remoteBranch);
            if (!plan.target) throw new Error(`Cannot resolve branch ${branch}.`);
        }
    }
    validateChildPathOwnership(entry, plan.target);
    return plan;
}

async function prepareEntries(entries, options) {
    for (const entry of entries) {
        if (!fs.existsSync(entry.repoPath)) entry.depth = await cloneDepth(entry, options);
    }
    const checkRemote = Boolean((options.force || options.stash) && entries.some(entry => fs.existsSync(entry.repoPath)));
    await inspectRepositories('switch', entries, options.jobs, { checkRemote }, plans => {
        for (const [index, plan] of plans.entries()) {
            const entry = entries[index];
            if (plan.error) throw new WorkspaceSwitchError(entry.repoName, new Error(plan.error), []);
            entry.plan = plan;
        }
    });
}

function validatePreparedEntry(entry) {
    const { repoPath, plan, config } = entry;
    verifyPath(repoPath);
    if (plan.clone) {
        if (fs.existsSync(repoPath)) throw new Error(`Clone destination appeared during switch: ${repoPath}`);
        return;
    }
    if (directoryId(repoPath) !== plan.directoryId) throw new Error('Worktree directory changed during switch.');
    validateRepositoryRoot(entry);
    verifyNoGitOperation(repoPath);
    const current = readWorktree(repoPath, entry.childPaths);
    if (current.head !== plan.originalHead || current.branch !== plan.originalBranch) {
        throw new Error(`Checkout changed during switch: ${repoPath}`);
    }
    if (!config.commit && current.branch !== config.branch
        && revision(repoPath, 'refs/heads/' + config.branch) !== (plan.local || null)) {
        throw new Error(`Target branch changed during switch: ${repoPath}`);
    }
    validateChildPathOwnership(entry);
    if (plan.target !== current.head) validateChildPathOwnership(entry, plan.target);
    return current;
}

async function checkDirty(workspace, options = {}, entries, journal) {
    if (options.force && options.stash) throw new Error('--force and --stash are mutually exclusive.');
    const repoEntries = entries || switchEntries(workspace, options);
    if (!entries) validateWorkspaceRepositories(repoEntries);
    const pending = [];
    let allClean = true;
    for (const entry of repoEntries) {
        const { repoName, repoPath, childPaths } = entry;
        if (!fs.existsSync(repoPath)) continue;
        try {
            const state = entry.plan ? validatePreparedEntry(entry) : readWorktree(repoPath, childPaths);
            const status = state.dirtyStatus;
            if (!entry.plan && entries) entry.initial = { head: state.head, branch: state.branch };
            // A path-limited stash can re-add a staged gitlink deletion even
            // when Git reports failure. Keep the index intact in that case.
            if (options.stash && state.stagedChild) {
                throw new Error('Staged submodule changes must be committed or stashed manually.');
            }
            if (options.force || (status && options.stash)) pending.push(entry);
            else if (status) {
                console.error(`[DIRTY] Repository ${repoName} at ${repoPath} has uncommitted changes:\n${status}`);
                console.error('Please commit or stash your changes before switching.');
                allClean = false;
            }
        } catch (err) {
            console.error(`[ERROR] Failed to check status for ${repoName}: ${err.message}`);
            allClean = false;
        }
    }
    if (!allClean) return false;
    for (const entry of pending) {
        const { repoName, repoPath, childPaths } = entry;
        const cleanup = { repoName, repoPath, action: options.force ? 'force' : 'stash', status: 'started' };
        journal?.state.cleanup.push(cleanup);
        journal?.save();
        let operation = 'check worktree';
        try {
            if (entry.plan) validatePreparedEntry(entry);
            else {
                verifyPath(repoPath);
                validateRepositoryRoot(entry);
                validateChildPathOwnership(entry);
            }
            if (options.force) {
                if (!forceCleanRepository(entry)) return false;
            } else {
                console.log(`[STASH] Auto-stashing changes in ${repoName}...`);
                operation = 'stash changes';
                const before = revision(repoPath, 'refs/stash');
                runGitCommand(['stash', 'push', '-u', '-m', 'codews auto stash before switch',
                    '--', '.', ':(exclude,literal).codews',
                    ...childPaths.map(child => `:(exclude,literal)${child}`)], repoPath);
                const after = revision(repoPath, 'refs/stash');
                if (after && after !== before) cleanup.stash = after;
                operation = 'verify status after stashing';
                const newStatus = getRealDirtyStatus(repoPath, childPaths);
                if (newStatus) throw new Error(`Failed to completely stash ${repoName}:\n${newStatus}`);
            }
            cleanup.status = 'completed';
        } catch (err) {
            console.error(`[ERROR] Failed to ${operation} for ${repoName}: ${err.message}`);
            return false;
        } finally {
            if (cleanup.status === 'started') cleanup.status = 'failed';
            journal?.save();
        }
    }
    return true;
}

function createCloneDirectory(record, journal) {
    const { repoPath } = record;
    verifyPath(repoPath);
    fs.mkdirSync(path.dirname(repoPath), { recursive: true });
    fs.mkdirSync(repoPath);
    record.createdId = directoryId(repoPath);
    journal?.save();
}

function cloneRepository(entry, record, journal) {
    const { repoName, repoPath, config: { commit, url, branch } } = entry;
    let depth = entry.depth;
    console.log(`Cloning ${repoName}...`);
    createCloneDirectory(record, journal);
    if (depth === 'targeted') {
        runGitCommand(['init'], repoPath);
        runGitCommand(['remote', 'add', 'origin', url], repoPath);
        try {
            runGitCommand(['fetch', '--depth', '1', '--no-recurse-submodules', 'origin', commit], repoPath);
        } catch (err) {
            console.warn(`[WARN] Targeted fetch failed for ${repoName}. Retrying full clone. ${err.message}`);
            removeOwnedClone(record);
            createCloneDirectory(record, journal);
            depth = 0;
        }
    }
    if (depth !== 'targeted') {
        const args = ['clone', '--no-recurse-submodules'];
        if (depth > 0) args.push('--depth', String(depth), '--single-branch', '--no-tags');
        if (branch) args.push('-b', branch);
        args.push('--', url, path.basename(repoPath));
        runGitCommand(args, path.dirname(repoPath));
    }
    if (commit) {
        const target = resolveCommit(repoPath, commit);
        validateChildPathOwnership(entry, target);
        runGitCommand(['checkout', '--no-recurse-submodules', '--detach', target], repoPath);
    }
    validateChildPathOwnership(entry);
}

function switchExisting({ repoName, repoPath, config, plan }) {
    const { target, local, remote } = plan;
    const checkout = ['checkout', '--no-recurse-submodules', '--no-overwrite-ignore'];
    if (config.commit) {
        runGitCommand([...checkout, '--detach', target], repoPath);
    } else if (remote) {
        // A single-branch clone may not track this branch yet.
        const tracking = `refs/remotes/${remote}/${config.branch}`;
        if (revision(repoPath, tracking) !== target) throw new Error('Remote branch changed during switch.');
        const specs = runGitCommand(['config', '--get-all', `remote.${remote}.fetch`], repoPath, { allowMissing: true });
        if (!specs?.split('\n').some(spec => spec.endsWith(':' + tracking)
            || spec.endsWith(`:refs/remotes/${remote}/*`))) {
            runGitCommand(['remote', 'set-branches', '--add', '--', remote, config.branch], repoPath);
        }
        runGitCommand([...checkout, '-b', config.branch, '--track', tracking], repoPath);
    } else {
        if (plan.originalBranch !== config.branch) {
            runGitCommand([...checkout, config.branch, '--'], repoPath);
        }
        if (plan.noUpstream) console.warn(`[WARN] ${repoName}: local branch has no upstream. Skipping update.`);
        if (target !== local) fastForward(repoPath, target);
    }
}

function runPostHooks(entry, record, journal) {
    for (const [index, hook] of (entry.config.post_hooks || []).entries()) {
        console.log(`Running post_hook ${index + 1} for ${entry.repoName}...`);
        // Keep the API's display field. Persistent CLI records never contain shell text.
        const hookResult = { command: journal ? `post_hooks[${index}]` : redact(hook), status: 'started' };
        record.executedHooks.push(hookResult);
        journal?.save();
        try {
            runHookCommand(hook, entry.repoPath);
            hookResult.status = 'completed';
        } catch (err) {
            hookResult.status = 'failed';
            throw err;
        } finally {
            journal?.save();
        }
    }
}

async function checkoutWorkspace(workspace, options = {}, entries, journal) {
    const reposEntries = entries || switchEntries(workspace, options);
    if (!entries) {
        validateWorkspaceRepositories(reposEntries);
        await prepareEntries(reposEntries, options);
    }
    const mutationRecords = journal?.state.records || [];
    let currentRepository = null;
    try {
        for (const [index, entry] of reposEntries.entries()) {
            const { repoName, config, repoPath, childPaths, plan } = entry;
            currentRepository = repoName;
            console.log(`[${index + 1}/${reposEntries.length}] Processing ${repoName}...`);
            if (plan.clone && !config.url) {
                console.warn(`[WARN] Skipping ${repoName} - directory does not exist and no URL provided.`);
                continue;
            }
            const original = validatePreparedEntry(entry);
            const record = {
                repoName, repoPath, childPaths,
                snapshot: captureRepositorySnapshot(entry, original), executedHooks: []
            };
            mutationRecords.push(record);
            journal?.save();
            if (record.snapshot.dirtyStatus) throw new Error('Uncommitted changes before checkout.');
            if (plan.clone) cloneRepository(entry, record, journal);
            else switchExisting(entry);
            const current = readWorktree(repoPath, childPaths);
            record.resultHead = current.head;
            record.resultBranch = current.branch;
            journal?.save();
            if (!current.head || (plan.target && current.head !== plan.target)
                || (config.commit ? current.branch || !current.head.startsWith(config.commit.toLowerCase())
                    : config.branch && current.branch !== config.branch)) {
                throw new Error(`Unexpected checkout in ${repoName}.`);
            }
            if (options.hooks !== false) runPostHooks(entry, record, journal);
        }
        // A hook can change a different repository. Check the completed
        // workspace once after the last hook before announcing success.
        if (mutationRecords.some(record => record.executedHooks.length)) {
            for (const record of mutationRecords) {
                currentRepository = record.repoName;
                verifyPath(record.repoPath);
                validateRepositoryRoot(record);
                const final = readWorktree(record.repoPath, record.childPaths);
                if (record.resultHead !== final.head || record.resultBranch !== final.branch) {
                    throw new Error('Checkout changed while running post_hooks.');
                }
            }
        }
    } catch (err) {
        const results = rollbackWorkspace(mutationRecords);
        throw new WorkspaceSwitchError(currentRepository, err, results, journal?.state.cleanup);
    }
}

async function switchWorkspace(workspace, options) {
    const entries = switchEntries(workspace, options);
    validateTargets(workspace, entries);
    validateWorkspaceRepositories(entries);
    console.log('Validating workspace status...');
    if (!options.stash && !options.force && !await checkDirty(workspace, options, entries)) {
        throw new Error('Workspace validation failed. Switch aborted. Resolve the repository errors above and retry.');
    }
    const journal = beginJournal(workspace.workspaceRoot);
    try {
        await prepareEntries(entries, options);
        if ((options.stash || options.force) && !await checkDirty(workspace, options, entries, journal)) {
            const reason = options.force ? 'Forced workspace cleanup failed'
                : 'Automatic stashing failed or workspace status could not be verified';
            throw new Error(`${reason}. Switch aborted. Resolve the repository errors above and retry.`);
        }
        console.log(`Switching to environment: ${workspace.name}`);
        await checkoutWorkspace(workspace, options, entries, journal);
    } catch (err) {
        if (!err.recoveryReport && journal.state.cleanup.length) {
            err.recoveryReport = { cleanup: journal.state.cleanup, rollbackResults: [] };
        }
        if (err.recoveryReport?.rollbackResults.some(result => result.status !== 'restored')) {
            err.recoveryReport.pendingRecovery = workspace.workspaceRoot;
        } else {
            journal.close();
        }
        throw err;
    }
    journal.close();
    return journal.state.records;
}

module.exports = { checkDirty, checkoutWorkspace, switchWorkspace, prepareTarget };
