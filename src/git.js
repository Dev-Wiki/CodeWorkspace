// 保留 Git 层统一入口，工作树写入仅由切换和批量操作模块调度。
const fs = require('fs');
const { runGitCommand, redact } = require('./git/command');
const { resolveWorkspaceRepoEntries, adjustWorkspaceRoot } = require('./git/repository');
const { checkDirty, checkoutWorkspace, switchWorkspace } = require('./git/switch');
const { WorkspaceSwitchError, recoverWorkspace } = require('./git/recovery');
const { pullWorkspace, resetWorkspace } = require('./git/operations');
const { statusWorkspace, getWorkspaceLocalHeads, snapshotWorkspace, previewWorkspace } = require('./git/query');

function printSwitchSummary(workspace, records) {
    console.log('\n--- Workspace Switch Summary ---');
    const repoEntries = records || resolveWorkspaceRepoEntries(workspace);
    for (const { repoName, repoPath, resultBranch, resultHead } of repoEntries) {
        if (!fs.existsSync(repoPath)) {
            console.log(`${repoName.padEnd(20)} [MISSING] Not cloned`);
            continue;
        }
        try {
            const branch = (resultBranch ?? runGitCommand(['branch', '--show-current'], repoPath)) || 'Detached';
            const logMsg = runGitCommand(['log', '-1', '--no-show-signature', '--format=%h %s',
                resultHead || 'HEAD', '--'], repoPath, { offline: true });
            console.log(`${repoName.padEnd(20)} Branch: ${branch.padEnd(15)}`);
            console.log(`                     └─ ${logMsg}`);
        } catch (err) {
            console.log(`${repoName.padEnd(20)} [ERROR] ${err.message}`);
        }
    }
    console.log('--------------------------------\n');
}

module.exports = {
    WorkspaceSwitchError, adjustWorkspaceRoot, resolveWorkspaceRepoEntries,
    checkDirty, checkoutWorkspace, switchWorkspace, pullWorkspace, resetWorkspace,
    statusWorkspace, getWorkspaceLocalHeads, printSwitchSummary, previewWorkspace,
    snapshotWorkspace, recoverWorkspace, redact
};
