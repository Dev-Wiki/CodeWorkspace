const { Command, Option, InvalidArgumentError } = require('commander');
const { version } = require('../package.json');
const { loadConfig, getResolvedWorkspace, listConfigs, writeSnapshot, diffWorkspaces } = require('./config');
const {
    adjustWorkspaceRoot, resolveWorkspaceRepoEntries, switchWorkspace, pullWorkspace, resetWorkspace,
    statusWorkspace, getWorkspaceLocalHeads, printSwitchSummary, previewWorkspace,
    snapshotWorkspace, recoverWorkspace, redact
} = require('./git');

function workspaceFor(env, inferRoot = true) {
    const configResult = loadConfig(env);
    if (!configResult) throw new Error(`Configuration for '${env}' not found.`);
    const workspace = getResolvedWorkspace(configResult);
    if (inferRoot) adjustWorkspaceRoot(workspace);
    return workspace;
}

async function runWorkspaceAction(action, options) {
    const workspace = options.env === undefined ? null : workspaceFor(options.env, false);
    if (!await action(workspace, options)) process.exitCode = 1;
}

function printPreview(workspace, options) {
    const items = previewWorkspace(workspace, options);
    const blocked = options.dryRun && items.some(item => item.cleanup === 'blocked');
    if (options.json) {
        console.log(JSON.stringify({
            environment: workspace.name, root: workspace.workspaceRoot, ok: !blocked, repositories: items
        }, null, 2));
    } else {
        console.log(`${options.dryRun ? 'Dry run' : 'Validation'}: ${workspace.name} in ${workspace.workspaceRoot} (offline)`);
        for (const item of items) {
            const current = item.current ? `${item.current.branch || 'Detached'} ${item.current.head.slice(0, 10)}` : 'missing';
            console.log(`[${item.action.toUpperCase()}] ${item.name} (${item.path}): ${current} -> ${item.target}`);
            if (item.url) console.log(`  URL: ${item.url}  depth: ${item.strategy ?? item.depth}`);
            if (item.needsFetch || !item.current) console.log('  Target requires remote verification.');
            if (item.cleanup) console.log(`  Local changes: ${item.cleanup}`);
            for (const change of item.changes || []) console.log('  ' + change);
            for (const line of item.removals || []) console.log('  ' + line);
            if (item.hooks) console.log(`  Post hooks: ${item.hooks}`);
        }
        if (!options.dryRun) console.log(`Valid configuration: ${items.length} repositories.`);
    }
    if (blocked) process.exitCode = 1;
}

function parseJobs(value) {
    if (!/^[1-9]\d*$/.test(value) || Number(value) > 32) {
        throw new InvalidArgumentError('Expected an integer from 1 to 32.');
    }
    return Number(value);
}

async function run(argv) {
    const program = new Command();
    program.name('codews')
        .description('Workspace manager for multi-repo projects')
        .version(version)
        .option('-j, --jobs <n>', 'Concurrent inspections and fetches (1-32)', parseJobs, 4);

    program.command('switch <env>')
        .description('Switch workspace to a specific environment')
        .addOption(new Option('--stash', 'Auto-stash local changes').conflicts('force'))
        .option('--force', 'Discard tracked, untracked and ignored changes before switching')
        .addOption(new Option('--full', 'Use full clones').conflicts('targeted'))
        .option('--targeted', 'Try shallow fetching pinned commits with positive depth')
        .option('--no-hooks', 'Skip configured post_hooks')
        .option('--dry-run', 'Preview changes offline without modifying the workspace')
        .option('--json', 'Write the dry-run plan as JSON')
        .action(async (env, options) => {
            const workspace = workspaceFor(env);
            if (options.dryRun) return printPreview(workspace, options);
            if (options.json) throw new Error('switch --json requires --dry-run.');
            const records = await switchWorkspace(workspace, { ...options, jobs: program.opts().jobs });
            console.log('Switch completed successfully.');
            printSwitchSummary(workspace, records);
        });

    program.command('validate <env>')
        .description('Check resolved configuration, paths and local targets offline')
        .option('--json', 'Write validation results as JSON')
        .action((env, options) => printPreview(workspaceFor(env), options));

    program.command('pull')
        .description('Fast-forward each repository on its current branch')
        .option('-e, --env <env>', 'Select repositories with a configuration')
        .option('--force', 'Discard local changes and clean untracked and ignored files before updating')
        .action(options => runWorkspaceAction(pullWorkspace, { ...options, jobs: program.opts().jobs }));

    program.command('reset')
        .description('Restore each repository to its own current HEAD')
        .option('-e, --env <env>', 'Select repositories with a configuration')
        .requiredOption('--hard', 'Discard staged and unstaged changes to tracked files')
        .action(options => runWorkspaceAction(resetWorkspace, options));

    program.command('status')
        .description('Check Git status for all repositories in the workspace')
        .option('-e, --env <env>', 'Check against an environment')
        .option('--fetch', 'Fetch the upstream and report incoming and outgoing commits')
        .option('--json', 'Write status as JSON')
        .action(async options => {
            const workspace = options.env === undefined ? null : workspaceFor(options.env);
            if (!await statusWorkspace(workspace, process.cwd(), { ...options, jobs: program.opts().jobs })) {
                process.exitCode = 1;
            }
        });

    program.command('snapshot [name]')
        .description('Export exact local HEADs as a reusable environment (stdout or .codews/<name>.json)')
        .option('-e, --env <env>', 'Select repositories with a configuration')
        .option('-o, --output <file>', 'Create a new JSON file instead of printing to stdout')
        .action(async (name, options) => {
            const workspace = options.env === undefined ? null : workspaceFor(options.env);
            const snapshot = await snapshotWorkspace(workspace, { name, jobs: program.opts().jobs });
            writeSnapshot(snapshot, workspace?.workspaceRoot || process.cwd(), name, options.output);
        });

    program.command('diff <from> <to>')
        .description('Compare resolved repository configurations')
        .option('--json', 'Write differences as JSON')
        .action((from, to, options) => {
            const left = workspaceFor(from, false);
            const right = workspaceFor(to, false);
            resolveWorkspaceRepoEntries(left);
            resolveWorkspaceRepoEntries(right);
            const diff = diffWorkspaces(left, right, redact);
            if (options.json) return console.log(JSON.stringify(diff, null, 2));
            console.log(`${diff.from} -> ${diff.to}: ${diff.changes.length} differences`);
            for (const change of diff.changes) {
                console.log(`[${change.type.toUpperCase()}] ${change.name}`);
                for (const [key, value] of Object.entries(change.fields)) {
                    console.log(`  ${key}: ${value.before ?? '-'} -> ${value.after ?? '-'}`);
                }
            }
        });

    program.command('recover')
        .description('Inspect recovery information for an interrupted switch')
        .option('--root <path>', 'Workspace root', process.cwd())
        .addOption(new Option('--apply', 'Restore verified existing repositories').conflicts('acknowledge'))
        .option('--acknowledge', 'Clear the record after manual recovery without changing repositories')
        .action(options => {
            const result = recoverWorkspace(options.root, options);
            console.log(JSON.stringify(result, null, 2));
            if (result.ok === false) process.exitCode = 1;
        });

    program.command('list [namespace]')
        .description('List available environments in lookup order')
        .action(namespace => {
            const configs = listConfigs().filter(c => !namespace || c.name.startsWith(namespace + '/'));
            if (!configs.length) return console.log('No environments found. Check your .codews directories.');
            console.log('Available environments:');
            configs.forEach(c => console.log(`  - ${c.name.padEnd(25)} [${c.scope}]  ${c.path}`));
        });

    program.command('show <env>')
        .description('Show the clone URL, target branch and path for each configured repository')
        .option('--detail', 'Include the local HEAD and any configured commit pin')
        .action(async (env, options) => {
            const workspace = workspaceFor(env);
            const localHeads = options.detail ? await getWorkspaceLocalHeads(workspace, program.opts().jobs) : null;
            console.log(`Environment: ${workspace.name}`);
            console.log(`Root: ${workspace.workspaceRoot}`);
            console.log('\nRepositories:');
            for (const [repoName, config] of Object.entries(workspace.repos)) {
                console.log(`  ${repoName}`);
                console.log(`    URL:        ${config.url ? redact(config.url) : '(not configured)'}`);
                console.log(`    Branch:     ${config.branch || '(not configured)'}`);
                console.log(`    Path:       ${config.path || repoName}`);
                if (localHeads) {
                    if (config.commit) console.log(`    Pinned:     ${config.commit}`);
                    console.log(`    Local HEAD: ${localHeads.get(repoName)}`);
                }
            }
        });

    try {
        await program.parseAsync(argv);
    } catch (err) {
        const message = redact(err.message);
        if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: message }));
        else console.error(`${argv.includes('switch') ? 'Switch' : 'Command'} failed: ${message}`);
        if (err.recoveryReport) {
            console.error('Switch recovery report:');
            console.error(JSON.stringify(err.recoveryReport, null, 2));
        }
        process.exitCode = 1;
    }
}

module.exports = { run };
