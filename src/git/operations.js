const fs = require('fs');
const { runGitCommand, getBranchUpstream, fetchUpstreamComparison, fastForward } = require('./command');
const {
    selectRepositories, verifyNoGitOperation, validateChildPathOwnership, readWorktree,
    verifyPath, validateRepositoryRoot, forceCleanRepository, hardResetRepository
} = require('./repository');
const { inspectRepositories } = require('./parallel');

function checkRepository(entry) {
    if (entry.scanError) throw new Error(entry.scanError);
    if (!fs.existsSync(entry.repoPath)) throw new Error('Repository is missing.');
    verifyPath(entry.repoPath);
    validateRepositoryRoot(entry);
}

function preparePull(entry, { force }) {
    const { repoPath, childPaths } = entry;
    checkRepository(entry);
    verifyNoGitOperation(repoPath);
    const { branch, head, dirtyStatus } = readWorktree(repoPath, childPaths);
    if (!branch) throw new Error('HEAD is detached. Check out a branch before pulling.');
    if (!head) throw new Error('Repository has no commit.');
    const tracking = getBranchUpstream(repoPath, branch);
    if (!tracking) {
        throw new Error(`Branch ${JSON.stringify(branch)} has no upstream. Set a tracking branch before pulling.`);
    }
    validateChildPathOwnership(entry, head);
    if (!force && dirtyStatus) throw new Error(`Uncommitted changes. Commit or stash them before pulling.\n${dirtyStatus}`);
    const { target, ahead, behind } = fetchUpstreamComparison(repoPath, head, tracking);
    if (ahead && behind) {
        throw new Error(`Branch ${JSON.stringify(branch)} and its upstream have diverged (${ahead} ahead, ${behind} behind).`);
    }
    if (behind) validateChildPathOwnership(entry, target);
    return { head, branch, upstream: tracking.upstream, target, ahead, behind };
}

function pullRepository(entry, { head, branch, upstream, target, ahead, behind }, force) {
    const { repoName, repoPath } = entry;
    console.log(`[PULL] ${repoName} (${branch}) <- ${upstream}`);
    // A fetch, sibling operation, or external process can change state after inspection.
    checkRepository(entry);
    const current = readWorktree(repoPath, entry.childPaths);
    if (current.branch !== branch || current.head !== head || (!force && current.dirtyStatus)) {
        throw new Error('The worktree or HEAD changed during fetch. Retry the pull.');
    }
    verifyNoGitOperation(repoPath);
    if (force || behind) validateChildPathOwnership(entry, behind ? target : head);
    if (force && !forceCleanRepository(entry)) return false;
    if (behind) {
        fastForward(repoPath, target);
        console.log(`[UPDATED] ${repoName} (${branch}) ${head.slice(0, 7)} -> ${target.slice(0, 7)}`);
    } else {
        const detail = ahead ? `ahead by ${ahead} commit(s)` : 'up to date';
        console.log(`[OK] ${repoName} (${branch}) ${detail}`);
    }
    return true;
}

function runWorkspaceOperation(workspace, options, operation, runRepository) {
    const { root, entries, errors } = selectRepositories(workspace, process.cwd(), true);
    for (const error of errors) console.error('[ERROR] ' + error.error);
    if (!entries.length) throw new Error(`No repositories selected in ${root}.`);
    const scope = options.env ? `${root} (environment: ${options.env})` : root;
    console.log(`${operation} for ${entries.length} repositories in ${scope}`);

    function apply(plans) {
        let succeeded = 0;
        for (const [index, entry] of entries.entries()) {
            try {
                const plan = plans[index];
                if (plan?.error) throw new Error(plan.error);
                if (runRepository(entry, plan, options.force)) succeeded++;
            } catch (err) {
                console.error(`[ERROR] ${entry.repoName} (${entry.repoPath}): ${err.message}`);
            }
        }
        const failed = entries.length - succeeded;
        console.log(`${operation} completed: ${succeeded} succeeded, ${failed} failed.`);
        return failed === 0 && !errors.length;
    }
    return operation === 'Pull'
        ? inspectRepositories('pull', entries, options.jobs, { force: options.force }, apply)
        : apply([]);
}

function pullWorkspace(workspace = null, options = {}) {
    return runWorkspaceOperation(workspace, options, 'Pull', pullRepository);
}

function resetWorkspace(workspace = null, options = {}) {
    return runWorkspaceOperation(workspace, options, 'Reset', entry => {
        checkRepository(entry);
        const { repoName, repoPath } = entry;
        const head = runGitCommand(['rev-parse', '--verify', 'HEAD'], repoPath);
        validateChildPathOwnership(entry, head);
        hardResetRepository(repoPath);
        console.log(`[RESET] ${repoName} to ${head.slice(0, 7)}`);
        return true;
    });
}

module.exports = { pullWorkspace, resetWorkspace, preparePull };
