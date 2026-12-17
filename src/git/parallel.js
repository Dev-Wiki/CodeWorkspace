const { Worker, isMainThread, parentPort } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const { runGitCommand } = require('./command');

// Run the same Git inspection code in serial and parallel modes. Workers only
// inspect local state or fetch refs. All worktree writes stay on the main thread.
function inspect(task, entry, options) {
    try {
        switch (task) {
        case 'status': return require('./query').repositoryStatus(entry, options);
        case 'detail': return require('./query').localHead(entry);
        case 'snapshot': return require('./query').snapshotEntry(entry);
        case 'pull': return require('./operations').preparePull(entry, options);
        case 'switch': return require('./switch').prepareTarget(entry, options);
        default: throw new Error(`Unknown repository task: ${task}`);
        }
    } catch (err) {
        return { error: err.message };
    }
}

if (!isMainThread && require.main === module) {
    parentPort.on('message', ({ task, entry, options }) => {
        parentPort.postMessage(inspect(task, entry, options));
    });
}

function workGroups(task, entries, options) {
    if (task !== 'pull' && task !== 'switch' && !options.fetch) return entries.map((_, i) => [i]);
    // Linked worktrees share remote-tracking refs. Serialize those fetches
    // while allowing unrelated repositories to run independently.
    const groups = new Map();
    for (const [index, { repoPath }] of entries.entries()) {
        let key = path.join(repoPath, '.git');
        if (fs.statSync(key, { throwIfNoEntry: false })?.isFile()) {
            try {
                const common = runGitCommand(['rev-parse', '--git-common-dir'], repoPath);
                key = fs.realpathSync(path.resolve(repoPath, common));
            } catch (err) {
                // The per-repository inspector reports invalid worktrees.
                key = 'invalid';
            }
        }
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(index);
    }
    return [...groups.values()];
}

async function inspectParallel(task, entries, jobs, options) {
    const groups = workGroups(task, entries, options);
    const results = new Array(entries.length);
    const workers = [];
    let cursor = 0;
    try {
        const slots = [];
        for (let i = 0; i < Math.min(jobs, groups.length); i++) {
            const worker = new Worker(__filename);
            workers.push(worker);
            slots.push(new Promise((resolve, reject) => {
                let index;
                let group;
                function next() {
                    if (!group?.length) group = groups[cursor++];
                    if (!group) return resolve();
                    index = group.shift();
                    worker.postMessage({ task, entry: entries[index], options });
                }
                worker.on('message', result => {
                    results[index] = result;
                    next();
                });
                worker.on('error', reject);
                worker.on('exit', code => reject(new Error(`Git worker exited early (${code}).`)));
                next();
            }));
        }
        await Promise.all(slots);
        return results;
    } finally {
        await Promise.all(workers.map(worker => worker.terminate()));
    }
}

// Keep the existing synchronous, single-job API used by library callers.
function inspectRepositories(task, entries, jobs, options, consume) {
    if (jobs > 1 && entries.length > 1) {
        return inspectParallel(task, entries, jobs, options).then(consume);
    }
    return consume(entries.map(entry => inspect(task, entry, options)));
}

module.exports = { inspectRepositories };
