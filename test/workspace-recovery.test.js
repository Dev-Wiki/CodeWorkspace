const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../test-support/workspace');

function interrupt(f) {
    const { workspace, env, init, git, commit, config } = f;
    const repo = init('App');
    const original = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-b', 'feature');
    const feature = commit(repo, 'feature');
    git(repo, 'checkout', 'main');
    config('dev', { App: { branch: 'feature', post_hooks: ['git tag never-executed'] } });
    // Exit precisely when the first hook starts, after the new HEAD is on disk.
    const result = spawnSync(process.execPath, ['-e', `
        require('child_process').execSync = () => process.exit(72);
        require(${JSON.stringify(require.resolve('../src/cli'))}).run(['node', 'codews', 'switch', 'dev']);
    `], { cwd: workspace, env, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 72, result.stderr);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), feature);
    return { repo, original, feature };
}

test('interrupted switch holds a private journal, then safely restores the clean worktree', t => {
    const f = fixture(t);
    const { repo, original, feature } = interrupt(f);
    const { root, workspace, ok, run, git } = f;
    const blocked = run(workspace, 'switch', 'dev', '--force');
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /interrupted switch/);
    const pending = JSON.parse(ok(root, 'recover', '--root', workspace));
    assert.equal(pending.records[0].snapshot.head, original);
    assert.equal(pending.records[0].resultHead, feature);
    assert.equal(pending.records[0].executedHooks[0].status, 'started');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), feature);
    const recovered = JSON.parse(ok(workspace, 'recover', '--apply'));
    assert.equal(recovered.ok, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
    assert.equal(git(repo, 'branch', '--show-current'), 'main');
    assert.equal(git(repo, 'tag', '--list'), '');
    assert.match(run(workspace, 'recover').stderr, /No pending recovery/);
    ok(workspace, 'switch', 'dev', '--no-hooks');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), feature);
});

test('recovery refuses new edits and acknowledgement clears only the journal', t => {
    const f = fixture(t);
    const { repo, feature } = interrupt(f);
    const { workspace, ok, run, git } = f;
    const tracked = path.join(repo, 'tracked.txt');
    fs.writeFileSync(tracked, 'new local work');
    const result = run(workspace, 'recover', '--apply');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /manual-recovery-required/);
    assert.equal(JSON.parse(ok(workspace, 'recover', '--acknowledge')).acknowledged, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), feature);
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'new local work');
});

test('recovery refuses a worktree replaced after interruption', t => {
    const f = fixture(t);
    const { repo } = interrupt(f);
    const { workspace, init, run, git } = f;
    fs.renameSync(repo, repo + '.saved');
    init('App');
    const original = git(repo, 'rev-parse', 'HEAD');
    const result = run(workspace, 'recover', '--apply');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /directory changed/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
});
