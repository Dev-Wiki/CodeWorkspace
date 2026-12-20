const fs = require('fs');
const path = require('path');
const { runGitCommand } = require('./command');

const discoveryExclusions = new Set(['.cache', 'node_modules', 'oh_modules']);

function adjustWorkspaceRoot(workspace) {
    if (workspace.scope !== 'Global') return;
    let toplevel;
    try {
        toplevel = runGitCommand(['rev-parse', '--show-toplevel'], process.cwd());
    } catch (err) {
        // A new workspace need not be inside a repository.
        if (!findGitParent(process.cwd())) return;
        throw err;
    }
    if (!toplevel) return;
    const current = fs.realpathSync(toplevel);
    const roots = new Set();
    for (const [name, config] of Object.entries(workspace.repos)) {
        const relative = path.normalize(config.path || name).replace(/[\\/]+$/, '');
        if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) continue;
        let root = current;
        if (relative !== '.') {
            for (const part of relative.split(path.sep)) root = path.dirname(root);
        }
        if (path.relative(current, path.resolve(root, relative)) === '') roots.add(root);
    }
    if (roots.size > 1) throw new Error('Ambiguous workspace root. Run from the workspace root.');
    if (roots.size === 1) workspace.workspaceRoot = [...roots][0];
}

function findGitParent(dir) {
    while (!fs.existsSync(path.join(dir, '.git'))) {
        const parent = path.dirname(dir);
        if (parent === dir) return false;
        dir = parent;
    }
    return true;
}

function readWorktree(repoPath, childPaths = [], preserveWorkspaceConfig = true, expandUntracked = false) {
    // NUL-delimited porcelain avoids quoted paths, even with whitespace or non-ASCII names.
    const args = ['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind'];
    // Otherwise Git can collapse an untracked nested worktree to e.g. "? .cache/".
    if (childPaths.length || expandUntracked) args.push('--untracked-files=all');
    if (childPaths.length > 0) {
        args.push('--', '.',
            ...childPaths.map(child => `:(exclude,literal)${child}`));
    }
    const records = runGitCommand(args, repoPath, { offline: true }).split('\0');
    let branch = '';
    let head = '';
    const changes = [];
    for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (!record) continue;
        if (record.startsWith('# branch.head ')) branch = record.slice(14);
        else if (record.startsWith('# branch.oid ')) head = record.slice(13);
        else if (!record.startsWith('# ')) {
            if (record.startsWith('? ')) {
                const filePath = record.slice(2);
                if (preserveWorkspaceConfig && filePath.startsWith('.codews/')) continue;
                if (fs.existsSync(path.join(repoPath, filePath, '.git'))) continue;
            }
            const fields = record.split(' ');
            const pathIndex = { '1': 8, '2': 9, u: 10 }[fields[0]];
            if (pathIndex) {
                const original = fields[0] === '2' ? records[++i] + ' -> ' : '';
                changes.push(`${fields[1]} ${original}${fields.slice(pathIndex).join(' ')}`);
            } else changes.push(record);
        }
    }
    let stagedChild = false;
    if (childPaths.length > 0) {
        // Staged gitlinks still belong to the parent.
        const staged = runGitCommand(['diff', '--cached', '--name-status', '--',
            ...childPaths.map(child => `:(literal)${child}`)], repoPath, { offline: true });
        stagedChild = Boolean(staged);
        if (staged) changes.push('[INDEX] ' + staged);
    }
    return {
        branch: branch === '(detached)' ? '' : branch,
        head: head === '(initial)' ? '' : head,
        dirtyStatus: changes.join('\n'), stagedChild
    };
}

function readSelectedWorktree({ repoPath, childPaths, skippedPaths }) {
    return readWorktree(repoPath, childPaths, true, skippedPaths?.length);
}

function getRealDirtyStatus(repoPath, childPaths, preserveWorkspaceConfig) {
    return readWorktree(repoPath, childPaths, preserveWorkspaceConfig).dirtyStatus;
}

function isOutside(root, target) {
    const relative = path.relative(root, target);
    return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

function canonicalizePotentialPath(targetPath) {
    let existingPath = targetPath;
    const missingSegments = [];

    while (!fs.existsSync(existingPath)) {
        const parentPath = path.dirname(existingPath);
        if (parentPath === existingPath) {
            throw new Error(`Unable to resolve repository path: ${targetPath}`);
        }
        missingSegments.unshift(path.basename(existingPath));
        existingPath = parentPath;
    }

    return path.resolve(fs.realpathSync(existingPath), ...missingSegments);
}

function assignChildPaths(entries, paths = entries.map(entry => entry.repoPath), field = 'childPaths') {
    const byPath = new Map();
    for (const entry of entries) {
        entry[field] = [];
        byPath.set(entry.repoPath, entry);
    }
    for (const child of new Set(paths)) {
        let current = child;
        while (path.dirname(current) !== current) {
            current = path.dirname(current);
            const parent = byPath.get(current);
            if (parent) parent[field].push(path.relative(current, child).split(path.sep).join('/'));
        }
    }
}

function resolveWorkspaceRepoEntries(workspace) {
    if (typeof workspace.workspaceRoot !== 'string' || !workspace.workspaceRoot.trim()) {
        throw new Error('Workspace root must be a filesystem path.');
    }
    const root = fs.realpathSync(workspace.workspaceRoot);
    if (!fs.statSync(root).isDirectory()) throw new Error(`Invalid workspace root: ${root}`);
    const seen = new Map();
    const entries = Object.entries(workspace.repos).map(([repoName, config]) => {
        const configuredPath = config.path ?? repoName;
        if (typeof configuredPath !== 'string' || !configuredPath.trim()) {
            throw new Error(`Repository path for ${JSON.stringify(repoName)} must be a string.`);
        }
        const repoPath = canonicalizePotentialPath(path.resolve(root, configuredPath));
        if (isOutside(root, repoPath)) {
            throw new Error(`Repository path for ${JSON.stringify(repoName)} escapes workspace root: `
                + `${JSON.stringify(configuredPath)} resolves to ${JSON.stringify(repoPath)}`);
        }
        if (path.relative(root, repoPath).split(path.sep).some(p => /^\.(git|codews)$/i.test(p))) {
            throw new Error(`Reserved repository path: ${configuredPath}`);
        }
        const key = process.platform === 'win32' ? repoPath.toLowerCase() : repoPath;
        if (seen.has(key)) {
            throw new Error(`Duplicate repository path for ${seen.get(key)} and ${repoName}: ${repoPath}`);
        }
        seen.set(key, repoName);
        return { repoName, config, repoPath };
    });
    assignChildPaths(entries);
    return entries;
}

function verifyPath(repoPath) {
    if (canonicalizePotentialPath(repoPath) !== repoPath) {
        throw new Error(`The worktree path changed after repository discovery: ${repoPath}`);
    }
}

function validateRepositoryRoot({ repoName, repoPath }) {
    try {
        const actualRoot = runGitCommand(['rev-parse', '--show-toplevel'], repoPath);
        if (path.relative(fs.realpathSync(repoPath), fs.realpathSync(actualRoot)) !== '') {
            throw new Error(`expected ${JSON.stringify(repoPath)}, Git reports ${JSON.stringify(actualRoot)}`);
        }
    } catch (err) {
        throw new Error(`Repository ${JSON.stringify(repoName)} is not a valid Git worktree root: ${err.message}`);
    }
}

function validateChildPathOwnership({ repoName, repoPath, childPaths, skippedPaths = [] }, revision = 'HEAD') {
    const paths = [...childPaths, ...skippedPaths];
    if (!paths.length) return;
    // Check both the committed tree and the index: reset --hard restores HEAD,
    // including paths staged for deletion, and can overwrite a nested repository.
    const ancestors = [...new Set(paths.flatMap(child => {
        const parts = child.split('/');
        return parts.slice(0, -1).map((part, index) => parts.slice(0, index + 1).join('/'));
    }))];
    // A tree at the child path already proves overlap. Avoid recursive full-tree
    // output (and its subprocess buffer limit) for unrelated parent files.
    const records = [
        ...[...paths, ...ancestors].map(targetPath => runGitCommand([
            'ls-tree', '-z', '--full-tree', revision, '--', targetPath
        ], repoPath)),
        runGitCommand(['ls-files', '--stage', '-z', '--',
            ...paths.map(child => `:(literal)${child}`)], repoPath),
        ...ancestors.map(ancestor => runGitCommand(['ls-files', '--stage', '-z', '--',
            `:(literal)${ancestor}`, `:(exclude,literal)${ancestor}/`], repoPath))
    ];
    const overlaps = new Set();
    for (const record of records.flatMap(output => output.split('\0').filter(Boolean))) {
        const tab = record.indexOf('\t');
        const trackedPath = record.slice(tab + 1);
        // A gitlink represents a submodule, not files owned by the parent.
        if (record.startsWith('160000 ')) continue;
        const overlapsPath = child => trackedPath === child
            || trackedPath.startsWith(`${child}/`)
            || (!record.startsWith('040000 ') && child.startsWith(`${trackedPath}/`));
        const conflict = childPaths.find(overlapsPath);
        if (conflict) {
            throw new Error(`Repository ${JSON.stringify(repoName)} has a tracked path conflict: `
                + `${JSON.stringify(trackedPath)} overlaps configured child ${JSON.stringify(conflict)}.`);
        }
        for (const dir of skippedPaths) {
            if (overlapsPath(dir)) overlaps.add(dir);
        }
    }
    // A parent may legitimately track files in a dependency directory. Only
    // inspect that subtree for real nested worktrees when a write could overlap.
    if (overlaps.size) {
        const nested = [];
        const errors = [];
        for (const dir of overlaps) {
            const directory = path.join(repoPath, dir);
            verifyPath(directory);
            findGitRepositories(directory, nested, errors);
        }
        if (errors.length) throw new Error(errors.map(item => item.error).join('\n'));
        const parent = { repoName, repoPath };
        assignChildPaths([parent], nested);
        validateChildPathOwnership(parent, revision);
    }
}

function validateWorkspaceRepositories(entries) {
    // Finish every read-only check before the first reset, stash, clone or checkout.
    for (const entry of entries) {
        if (fs.existsSync(entry.repoPath)) validateRepositoryRoot(entry);
    }
    for (const entry of entries) {
        if (fs.existsSync(entry.repoPath)) validateChildPathOwnership(entry);
    }
}

function verifyNoGitOperation(repoPath) {
    const gitDir = runGitCommand(['rev-parse', '--absolute-git-dir'], repoPath);
    const operationMarkers = [
        'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply',
        'rebase-merge', 'sequencer', 'BISECT_START'
    ];
    if (operationMarkers.some(marker => fs.existsSync(path.join(gitDir, marker)))) {
        throw new Error('A Git operation is in progress. Finish or abort it before continuing.');
    }
}

function findGitRepositories(rootPath, repositories, errors, skipped) {
    const pending = [rootPath];
    while (pending.length) {
        const directory = pending.pop();
        let children;
        try {
            children = fs.readdirSync(directory, { withFileTypes: true });
        } catch (err) {
            errors.push({ path: directory, error: `Unable to scan directory ${directory}: ${err.message}` });
            continue;
        }
        if (children.some(child => child.name === '.git')) repositories.push(directory);
        for (const child of children.reverse()) {
            if (child.isDirectory() && child.name !== '.git' && child.name !== '.codews') {
                const name = process.platform === 'win32' ? child.name.toLowerCase() : child.name;
                const childPath = path.join(directory, child.name);
                if (skipped && discoveryExclusions.has(name)) skipped.push(childPath);
                else pending.push(childPath);
            }
        }
    }
}

function selectRepositories(workspace, currentDir = process.cwd(), scanNested = false, force = false) {
    const root = fs.realpathSync(workspace ? workspace.workspaceRoot : currentDir);
    const entries = workspace ? resolveWorkspaceRepoEntries(workspace) : [];
    const discovered = [];
    const errors = [];
    if (!workspace) {
        const skipped = [];
        findGitRepositories(root, discovered, errors, skipped);
        for (const repoPath of discovered) {
            entries.push({ repoPath, repoName: path.relative(root, repoPath) || path.basename(root) });
        }
        if (skipped.length) {
            assignChildPaths(entries, skipped, 'skippedPaths');
            if (force) {
                // Clean ordinary files as before, but exclude nested worktrees
                // from the parent clean without adding them as operation targets.
                const protectedDirs = new Set(entries.flatMap(entry =>
                    entry.skippedPaths.map(dir => path.join(entry.repoPath, dir))));
                for (const dir of protectedDirs) findGitRepositories(dir, discovered, errors);
                for (const entry of entries) entry.skippedPaths = [];
            }
        }
    } else if (scanNested) {
        // Only scan selected subtrees. Unselected repositories below them still
        // need protection from a parent reset or fast-forward.
        const descendants = new Set(entries.flatMap(entry =>
            entry.childPaths.map(child => path.join(entry.repoPath, child))));
        for (const entry of entries) {
            if (!descendants.has(entry.repoPath) && fs.existsSync(entry.repoPath)) {
                findGitRepositories(entry.repoPath, discovered, errors);
            }
        }
    }
    if (discovered.length) assignChildPaths(entries, [...discovered, ...entries.map(entry => entry.repoPath)]);
    if (scanNested && errors.length) {
        for (const entry of entries) {
            const failure = errors.find(e => !isOutside(entry.repoPath, e.path));
            if (failure) entry.scanError = failure.error;
        }
    }
    return { root, entries, errors };
}

function switchEntries(workspace, { force } = {}) {
    const { entries, errors } = selectRepositories(workspace, process.cwd(), Boolean(force));
    if (errors.length) throw new Error(errors.map(item => item.error).join('\n'));
    // Stable topological order: promote configured ancestors before a child.
    const byPath = new Map(entries.map(entry => [entry.repoPath, entry]));
    const ordered = new Set();
    for (const entry of entries) {
        const ancestors = [];
        let parent = entry.repoPath;
        while (path.dirname(parent) !== parent) {
            parent = path.dirname(parent);
            if (byPath.has(parent)) ancestors.push(byPath.get(parent));
        }
        for (const ancestor of ancestors.reverse()) ordered.add(ancestor);
        ordered.add(entry);
    }
    return [...ordered];
}

function hardResetRepository(repoPath) {
    runGitCommand(['reset', '--hard', '--no-recurse-submodules'], repoPath);
}

function cleanArguments(childPaths, dryRun = false) {
    const args = ['clean', dryRun ? '-ndx' : '-xdf', '-e', '/.codews/'];
    for (const child of childPaths) {
        args.push('-e', '/' + child.replace(/[\\*?\[\]]/g, '\\$&') + '/');
    }
    return args;
}

function forceCleanRepository({ repoName, repoPath, childPaths }) {
    let operation = 'reset tracked files';
    try {
        console.log(`[FORCE] Hard resetting and cleaning ${repoName}...`);
        hardResetRepository(repoPath);
        operation = 'clean untracked and ignored files';
        runGitCommand(cleanArguments(childPaths), repoPath);
        operation = 'verify status after forced cleanup';
        const newStatus = getRealDirtyStatus(repoPath, childPaths);
        if (newStatus) {
            console.error(`[ERROR] Failed to completely clean ${repoName}:\n${newStatus}`);
            return false;
        }
        return true;
    } catch (err) {
        console.error(`[ERROR] Failed to ${operation} for ${repoName}: ${err.message}`);
        if (operation === 'clean untracked and ignored files') {
            console.error('[HINT] Files may be in use or not removable. Close any IDE (e.g. DevEco Studio) and indexing processes using this repository, check file permissions, and retry.');
        }
        return false;
    }
}

module.exports = {
    adjustWorkspaceRoot, getRealDirtyStatus, readWorktree, readSelectedWorktree, resolveWorkspaceRepoEntries,
    validateRepositoryRoot, validateChildPathOwnership, validateWorkspaceRepositories,
    verifyPath, verifyNoGitOperation, selectRepositories, switchEntries, hardResetRepository,
    cleanArguments, forceCleanRepository, isOutside
};
