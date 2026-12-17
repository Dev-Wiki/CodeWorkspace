const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { runGitCommand, revision, redact } = require('./command');
const {
    readWorktree, verifyPath, validateRepositoryRoot, validateChildPathOwnership,
    verifyNoGitOperation, isOutside
} = require('./repository');

function directoryId(repoPath) {
    const stat = fs.lstatSync(repoPath, { bigint: true });
    if (!stat.isDirectory()) throw new Error(`Expected a worktree directory: ${repoPath}`);
    return `${stat.dev}:${stat.ino}`;
}

function captureRepositorySnapshot({ repoPath }, state) {
    if (!state) return { existed: false };
    if (!state.head) throw new Error(`No original commit to restore at ${repoPath}`);
    return { existed: true, directoryId: directoryId(repoPath), ...state };
}

function buildRecoveryActions(record) {
    const { repoPath, snapshot } = record;
    if (!snapshot.existed) return [{ type: 'remove-directory', path: repoPath }];
    const args = ['checkout', '--no-recurse-submodules', '--no-overwrite-ignore'];
    if (snapshot.branch) args.push(snapshot.branch, '--');
    else args.push('--detach', snapshot.head);
    return [
        { type: 'git', cwd: repoPath, args },
        { type: 'git', cwd: repoPath, args: ['reset', '--hard', '--no-recurse-submodules', snapshot.head] }
    ];
}

function removeOwnedClone(record) {
    verifyPath(record.repoPath);
    if (!record.createdId || directoryId(record.repoPath) !== record.createdId) {
        throw new Error('The clone directory was replaced or is not owned by this switch.');
    }
    fs.rmSync(record.repoPath, { recursive: true, force: true });
}

function restoreExisting(record, interrupted) {
    const { repoPath, snapshot, childPaths } = record;
    if (directoryId(repoPath) !== snapshot.directoryId) throw new Error('Worktree directory changed.');
    validateRepositoryRoot(record);
    verifyNoGitOperation(repoPath);
    const state = readWorktree(repoPath, childPaths);
    if (state.dirtyStatus) throw new Error('New local changes detected. Automatic reset withheld.');
    if (state.head === snapshot.head && state.branch === snapshot.branch) return;
    if ((interrupted || record.resultHead)
        && (record.resultHead !== state.head || record.resultBranch !== state.branch)) {
        throw new Error('Current checkout does not match the last completed step. Inspect manually.');
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.head)
        || revision(repoPath, snapshot.head) !== snapshot.head) throw new Error('Invalid original HEAD.');
    if (snapshot.branch) {
        runGitCommand(['check-ref-format', '--branch', snapshot.branch], repoPath);
        const tip = revision(repoPath, 'refs/heads/' + snapshot.branch);
        if (tip !== snapshot.head && !(tip === record.resultHead && record.resultBranch === snapshot.branch)) {
            throw new Error('Original branch moved independently. Automatic reset withheld.');
        }
    }
    validateChildPathOwnership(record, snapshot.head);
    const [checkout, reset] = buildRecoveryActions(record);
    if (state.branch !== snapshot.branch || !state.branch) runGitCommand(checkout.args, repoPath);
    const restored = readWorktree(repoPath, childPaths);
    if (restored.branch !== snapshot.branch || restored.dirtyStatus) {
        throw new Error('Checkout changed before reset. Inspect manually.');
    }
    if (restored.head !== snapshot.head) {
        if (restored.head !== record.resultHead) throw new Error('Branch moved before reset.');
        runGitCommand(reset.args, repoPath);
    }
    const after = readWorktree(repoPath, childPaths);
    if (after.head !== snapshot.head || after.branch !== snapshot.branch || after.dirtyStatus) {
        throw new Error('Original checkout could not be fully restored.');
    }
}

function rollbackRepository(record, interrupted, protectedChild) {
    const { repoName, repoPath, snapshot, executedHooks } = record;
    const result = {
        repoName, repoPath, executedHooks,
        action: snapshot.existed ? 'restore-existing-repository' : 'remove-new-repository',
        status: 'restored', recoveryActions: buildRecoveryActions(record)
    };
    if (snapshot.dirtyStatus) {
        result.status = 'manual-recovery-required';
        result.recoveryActions = [];
        result.reason = 'Pre-existing changes detected; automatic destructive recovery was withheld.';
        result.originalStatus = snapshot.dirtyStatus;
        return result;
    }
    try {
        verifyPath(repoPath);
        if (snapshot.existed) {
            restoreExisting(record, interrupted);
        } else if (fs.existsSync(repoPath)) {
            if (interrupted || protectedChild || executedHooks.length) {
                throw new Error('Inspect this new directory manually before removing it.');
            }
            if (record.resultHead) {
                validateRepositoryRoot(record);
                const state = readWorktree(repoPath, [], false);
                if (state.dirtyStatus || state.head !== record.resultHead || state.branch !== record.resultBranch
                    || runGitCommand(['clean', '-ndx'], repoPath)) {
                    throw new Error('New work detected in clone. Removal withheld.');
                }
            }
            removeOwnedClone(record);
        }
    } catch (err) {
        result.status = 'manual-recovery-required';
        result.reason = redact(err.message);
        // Never suggest a blind deletion/reset after a failed ownership check.
        result.recoveryActions = [];
    }
    return result;
}

function rollbackWorkspace(records, interrupted = false) {
    const results = [];
    for (const record of records.slice().reverse()) {
        const protectedChild = results.some(r => r.status !== 'restored' && !isOutside(record.repoPath, r.repoPath));
        results.push(rollbackRepository(record, interrupted, protectedChild));
    }
    return results;
}

class WorkspaceSwitchError extends Error {
    constructor(failedRepository, cause, rollbackResults, cleanup = []) {
        super(`Repository ${JSON.stringify(failedRepository)} failed: ${redact(cause.message)}`);
        this.name = 'WorkspaceSwitchError';
        this.code = 'WORKSPACE_SWITCH_FAILED';
        this.recoveryReport = {
            failedRepository, originalError: redact(cause.message), rollbackResults, cleanup
        };
    }
}

// Recovery data belongs to the current user, not to the checked-out tree. A
// switch cannot overwrite an interrupted run. No Git credentials or config are stored.
function stateFile(root) {
    const key = createHash('sha256').update(root).digest('hex');
    return path.join(os.homedir(), '.codews', '.recovery', key + '.state');
}

function beginJournal(workspaceRoot) {
    const root = fs.realpathSync(workspaceRoot);
    const filename = stateFile(root);
    const state = { version: 1, root, pid: process.pid, startedAt: new Date().toISOString(), records: [], cleanup: [] };
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    try {
        fs.writeFileSync(filename, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        throw new Error(`Active or interrupted switch. Inspect with codews recover --root "${root}".`);
    }
    return {
        state,
        save() {
            const temp = filename + '.' + randomUUID();
            fs.writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            fs.renameSync(temp, filename);
        },
        close() { fs.unlinkSync(filename); }
    };
}

function recoverWorkspace(rootPath, { apply, acknowledge }) {
    const root = fs.realpathSync(rootPath);
    const filename = stateFile(root);
    if (!fs.existsSync(filename)) throw new Error(`No pending recovery for ${root}.`);
    const state = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (state.root !== root || state.version !== 1 || !Array.isArray(state.records)
        || !Number.isSafeInteger(state.pid) || state.pid < 1) throw new Error('Invalid recovery record.');
    if (!apply && !acknowledge) return state;
    try {
        process.kill(state.pid, 0);
        throw new Error('The original switch process is still running.');
    } catch (err) {
        if (err.code !== 'ESRCH') throw err;
    }
    if (acknowledge) {
        fs.unlinkSync(filename);
        return { acknowledged: true, root };
    }
    for (const { repoPath, childPaths } of state.records) {
        if (isOutside(root, repoPath) || !path.isAbsolute(repoPath)
            || childPaths.some(child => isOutside(repoPath, path.resolve(repoPath, child)))) {
            throw new Error('Invalid paths in recovery record.');
        }
    }
    const rollbackResults = rollbackWorkspace(state.records, true);
    const ok = rollbackResults.every(item => item.status === 'restored');
    if (ok) fs.unlinkSync(filename);
    return { root, ok, rollbackResults, cleanup: state.cleanup };
}

module.exports = {
    WorkspaceSwitchError, directoryId, captureRepositorySnapshot, rollbackWorkspace,
    removeOwnedClone, beginJournal, recoverWorkspace
};
