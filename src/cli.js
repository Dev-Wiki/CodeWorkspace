const { Command } = require('commander');
const { version } = require('../package.json');
const { loadConfig, getResolvedWorkspace, listConfigs } = require('./config');
const {
    checkDirty, checkoutWorkspace, pullWorkspace, resetWorkspace,
    statusWorkspace, getWorkspaceLocalHeads, printSwitchSummary
} = require('./git');
const path = require('path');
const fs = require('fs');

const { execSync } = require('child_process');

function adjustWorkspaceRoot(workspace) {
    try {
        const toplevel = execSync('git rev-parse --show-toplevel', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (toplevel) {
            const basename = path.basename(toplevel);
            for (const [repoName, config] of Object.entries(workspace.repos)) {
                const p = config.path || repoName;
                if (p === basename || p.endsWith('/' + basename) || p.endsWith('\\' + basename)) {
                    let root = toplevel;
                    const parts = p.split(/[/\\]/);
                    for (let i = 0; i < parts.length; i++) {
                        root = path.dirname(root);
                    }
                    if (fs.existsSync(root)) {
                        workspace.workspaceRoot = root;
                    }
                    break;
                }
            }
        }
    } catch (e) {
        // Ignore errors if not in a git repo
    }
}

function runWorkspaceAction(name, action, options) {
    try {
        let workspace = null;
        if (options.env) {
            const configResult = loadConfig(options.env);
            if (!configResult) {
                throw new Error(`Configuration for '${options.env}' not found.`);
            }
            workspace = getResolvedWorkspace(configResult);
        }
        if (action(workspace, options)) return;
    } catch (err) {
        console.error(`${name} failed:`, err.message);
    }
    process.exitCode = 1;
}

function run(argv) {
    const program = new Command();
    program
        .name('codews')
        .description('Workspace manager for multi-repo projects')
        .version(version);

    program.command('switch <env>')
        .description('Switch workspace to a specific environment')
        .option('--stash', 'Auto-stash changes before switching')
        .option('--force', 'Force reset and clean changes before switching')
        .option('--full', 'Force full clone (depth=0) for all repositories, overriding shallow configurations')
        .action(async (env, options) => {
            try {
                const configResult = loadConfig(env);
                if (!configResult) {
                    console.error(`Error: Configuration for '${env}' not found.`);
                    process.exit(1);
                }
                const workspace = getResolvedWorkspace(configResult);
                adjustWorkspaceRoot(workspace);
                
                console.log('Validating workspace status...');
                const isClean = await checkDirty(workspace, options);
                if (!isClean) {
                    const reason = options.force
                        ? 'Forced workspace cleanup failed'
                        : options.stash
                            ? 'Automatic stashing failed or workspace status could not be verified'
                            : 'Workspace validation failed';
                    console.error(`Error: ${reason}. Switch aborted. Resolve the repository errors above and retry.`);
                    process.exit(1);
                }

                console.log(`Switching to environment: ${env}`);
                await checkoutWorkspace(workspace, options);
                console.log('Switch completed successfully.');
                printSwitchSummary(workspace);
            } catch (err) {
                console.error('Switch failed:', err.message);
                if (err.recoveryReport) {
                    console.error('Switch recovery report:');
                    console.error(JSON.stringify(err.recoveryReport, null, 2));
                }
                process.exit(1);
            }
        });

    program.command('pull')
        .description('Fast-forward each repository on its current branch')
        .option('-e, --env <env>', 'Use an environment configuration to select repositories')
        .option('--force', 'Discard uncommitted changes and clean untracked and ignored files before updating')
        .action(options => runWorkspaceAction('Pull', pullWorkspace, options));

    program.command('reset')
        .description('Restore each repository to its own current HEAD')
        .option('-e, --env <env>', 'Use an environment configuration to select repositories')
        .requiredOption('--hard', 'Discard staged and unstaged changes to tracked files')
        .action(options => runWorkspaceAction('Reset', resetWorkspace, options));

    program.command('status')
        .description('Check git status for all repositories in the current workspace')
        .option('-e, --env <env>', 'Specify environment to check against')
        .option('--fetch', 'Fetch the upstream of each current branch and report incoming and outgoing commits')
        .action((options) => {
            let workspace = null;
            if (options.env) {
                const configResult = loadConfig(options.env);
                if (!configResult) {
                    console.error(`Error: Configuration for '${options.env}' not found.`);
                    process.exit(1);
                }
                workspace = getResolvedWorkspace(configResult);
                adjustWorkspaceRoot(workspace);
            }
            if (!statusWorkspace(workspace, process.cwd(), options)) process.exitCode = 1;
        });

    program.command('list [namespace]')
        .description('List all available environments in the current scope')
        .action((namespace) => {
            const configs = listConfigs();
            const filteredConfigs = namespace 
                ? configs.filter(c => c.name.startsWith(namespace + '/'))
                : configs;

            if (filteredConfigs.length === 0) {
                console.log('No environments found. Check your .codews directories.');
                return;
            }
            console.log('Available environments:');
            filteredConfigs.forEach(c => {
                console.log(`  - ${c.name.padEnd(25)} [${c.scope}]  ${c.path}`);
            });
        });

    program.command('show <env>')
        .description('Show the clone URL, target branch and path for each configured repository')
        .option('--detail', 'Include the local HEAD and any configured commit pin')
        .action((env, options) => {
            const configResult = loadConfig(env);
            if (!configResult) {
                console.error(`Error: Configuration for '${env}' not found.`);
                process.exit(1);
            }
            const workspace = getResolvedWorkspace(configResult);
            adjustWorkspaceRoot(workspace);
            console.log(`Environment: ${workspace.name}`);
            console.log(`Root: ${workspace.workspaceRoot}`);
            console.log('\nRepositories:');
            const localHeads = options.detail ? getWorkspaceLocalHeads(workspace) : null;
            for (const [repoName, config] of Object.entries(workspace.repos)) {
                console.log(`  ${repoName}`);
                // Shared clone lists should omit credentials embedded in HTTP URLs.
                const url = config.url && config.url.replace(/^(https?:\/\/)[^/?#]*@/i, '$1');
                console.log(`    URL:        ${url || '(not configured)'}`);
                console.log(`    Branch:     ${config.branch || '(not configured)'}`);
                console.log(`    Path:       ${config.path || repoName}`);
                if (localHeads) {
                    if (config.commit) console.log(`    Pinned:     ${config.commit}`);
                    console.log(`    Local HEAD: ${localHeads.get(repoName)}`);
                }
            }
        });

    program.parse(argv);
}

module.exports = { run };
