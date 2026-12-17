const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixture } = require('../test-support/workspace');

test('targeted fetching creates the missing cwd and runs post_hooks exactly once', t => {
    const { root, workspace, init, git, config, commit, ok } = fixture(t);
    const source = init('source', root);
    const target = git(source, 'rev-parse', 'HEAD');
    commit(source, 'new');
    config('targeted', { App: { url: pathToFileURL(source).href, commit: target, depth: 1,
        post_hooks: ['git tag marker'] } });
    const app = path.join(workspace, 'App');
    const preview = flags => JSON.parse(ok(workspace, 'switch', 'targeted', '--dry-run', '--json', ...flags)).repositories[0];
    assert.equal(preview([]).depth, 0);
    assert.equal(preview(['--full']).depth, 0);
    assert.equal(preview(['--targeted']).strategy, 'targeted');
    ok(workspace, 'switch', 'targeted', '--targeted');
    assert.equal(git(app, 'rev-parse', 'HEAD'), target);
    assert.equal(git(app, 'branch', '--show-current'), '');
    assert.equal(git(app, 'rev-parse', '--is-shallow-repository'), 'true');
    assert.equal(git(app, 'rev-parse', 'marker'), target);
});

test('rejected shallow fetch falls back to a full clone; --no-hooks skips configured commands', t => {
    const { root, workspace, init, git, config, commit, run, ok } = fixture(t);
    const source = init('source', root);
    const target = git(source, 'rev-parse', 'HEAD');
    commit(source, 'new');
    config('pin', { App: { url: pathToFileURL(source).href, commit: target.slice(0, 10),
        depth: 1, post_hooks: ['git tag marker'] } });
    const result = run(workspace, 'switch', 'pin', '--targeted', '--no-hooks');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Retrying full clone/);
    const repo = path.join(workspace, 'App');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
    assert.equal(git(repo, 'rev-parse', '--is-shallow-repository'), 'false');
    assert.equal(git(repo, 'tag', '--list'), '');
    ok(workspace, 'switch', 'pin');
    assert.equal(git(repo, 'rev-parse', 'marker'), target);
});

test('switch fast-forwards the configured upstream even with a renamed local branch', t => {
    const { root, workspace, init, git, config, commit, ok } = fixture(t);
    const source = init('source', root);
    const repo = path.join(workspace, 'App');
    git(workspace, 'clone', '--origin', 'custom', source, repo);
    git(repo, 'branch', '-m', 'local');
    git(repo, 'config', 'pull.rebase', 'true');
    const target = commit(source, 'remote update');
    config('dev', { App: { branch: 'local' } });
    ok(workspace, 'switch', 'dev');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
    assert.equal(git(repo, 'branch', '--show-current'), 'local');
});

test('a divergent target stops a parallel switch before cleaning or running any hooks', t => {
    const { root, workspace, init, git, config, commit, run } = fixture(t);
    const first = init('First');
    const source = init('source', root);
    const second = path.join(workspace, 'Second');
    git(workspace, 'clone', source, second);
    const previous = commit(second, 'local');
    commit(source, 'remote');
    fs.writeFileSync(path.join(first, 'tracked.txt'), 'keep');
    config('dev', { First: { branch: 'main', post_hooks: ['git tag unexpected'] }, Second: { branch: 'main' } });
    const result = run(workspace, 'switch', 'dev', '--force', '--jobs', '2');
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /Switch completed|\[FORCE\]/);
    assert.match(result.stderr, /diverged/);
    assert.equal(git(first, 'tag', '--list'), '');
    assert.equal(fs.readFileSync(path.join(first, 'tracked.txt'), 'utf8'), 'keep');
    assert.equal(git(second, 'rev-parse', 'HEAD'), previous);
});

test('force and stash keep root workspace configuration and report the stash ID on failure', t => {
    const { workspace, init, config, git, ok, run } = fixture(t);
    const app = init('.');
    const file = config('dev', { Root: { path: '.', branch: 'main' } });
    fs.writeFileSync(path.join(app, 'extra.txt'), 'remove');
    ok(app, 'switch', 'dev', '--force');
    assert.ok(fs.existsSync(file));
    assert.equal(fs.existsSync(path.join(app, 'extra.txt')), false);
    config('stash', { Root: { path: '.', branch: 'main', post_hooks: ['git invalid-test-command'] } });
    fs.writeFileSync(path.join(app, 'tracked.txt'), 'save');
    fs.writeFileSync(path.join(app, 'extra.txt'), 'new');
    const result = run(app, 'switch', 'stash', '--stash');
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stderr.split('Switch recovery report:\n')[1]);
    assert.equal(report.cleanup[0].stash, git(app, 'rev-parse', 'stash@{0}'));
    assert.equal(report.cleanup[0].status, 'completed');
    assert.equal(git(app, 'show', 'stash@{0}:tracked.txt'), 'save');
    assert.equal(git(app, 'show', 'stash@{0}^3:extra.txt'), 'new');
    assert.ok(fs.existsSync(file));
    assert.ok(fs.existsSync(path.join(app, '.codews', 'stash.json')));
});

test('nested child HEAD differences are consistently excluded during preflight, status and rollback', t => {
    const { workspace, root, init, config, git, ok, commit, run } = fixture(t);
    const source = init('source', root);
    const parent = init('Parent');
    git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'Child');
    git(parent, 'commit', '-m', 'add child');
    const original = git(parent, 'rev-parse', 'HEAD');
    git(parent, 'checkout', '-b', 'target');
    commit(parent, 'next parent');
    git(parent, 'checkout', 'main');
    const child = path.join(parent, 'Child');
    const childPin = commit(child, 'independent child');
    const repos = { Parent: { branch: 'main' }, Child: { path: 'Parent/Child', commit: childPin } };
    config('before', repos);
    const before = JSON.parse(ok(workspace, 'status', '-e', 'before', '--json'));
    assert.ok(before.repositories.every(repo => !repo.dirty));
    config('dev', { ...repos, Parent: { branch: 'target' },
        Failure: { url: source, branch: 'no-such-branch' } });
    const result = run(workspace, 'switch', 'dev');
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stderr.split('Switch recovery report:\n')[1]);
    assert.equal(report.failedRepository, 'Failure');
    assert.deepEqual(report.rollbackResults.map(item => item.status), ['restored', 'restored', 'restored']);
    assert.equal(git(parent, 'rev-parse', 'HEAD'), original);
    assert.equal(git(parent, 'branch', '--show-current'), 'main');
    assert.equal(git(child, 'rev-parse', 'HEAD'), childPin);
});

test('a failed switch restores an already fast-forwarded branch to its original HEAD', t => {
    const { workspace, root, init, config, git, commit, run } = fixture(t);
    const remote = init('remote', root);
    git(workspace, 'clone', remote, 'App');
    const original = git(remote, 'rev-parse', 'HEAD');
    commit(remote, 'new head');
    config('dev', { App: { branch: 'main' }, Failure: { url: remote, branch: 'bad' } });
    const result = run(workspace, 'switch', 'dev');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /"status": "restored"/);
    assert.equal(git(path.join(workspace, 'App'), 'rev-parse', 'HEAD'), original);
});

test('switch errors and recovery JSON redact credentials and omit arbitrary hook stderr', t => {
    const { workspace, init, config, run } = fixture(t);
    init('App');
    config('fail', { App: { branch: 'main',
        post_hooks: ['git invalid-test-command --token example-secret https://user:example-secret@example.invalid/App.git'] } });
    const result = run(workspace, 'switch', 'fail');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Switch recovery report/);
    assert.doesNotMatch(result.stdout + result.stderr, /example-secret/);
});

test('force protects independently discovered children even when absent from the environment', t => {
    const { workspace, init, config, git, run } = fixture(t);
    const parent = init('Parent');
    const childPath = path.join(parent, 'Child');
    fs.writeFileSync(childPath, 'tracked');
    git(parent, 'add', 'Child');
    git(parent, 'commit', '-m', 'child path');
    fs.unlinkSync(childPath);
    const child = init('Parent/Child');
    fs.writeFileSync(path.join(child, 'tracked.txt'), 'keep');
    config('dev', { Parent: { branch: 'main' } });
    for (const args of [['--dry-run'], []]) {
        const result = run(workspace, 'switch', 'dev', '--force', ...args);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /tracked path conflict/);
    }
    assert.equal(fs.readFileSync(path.join(child, 'tracked.txt'), 'utf8'), 'keep');
});

test('a hook that changes HEAD cannot leave a successful switch result', t => {
    const { workspace, init, config, git, run } = fixture(t);
    const repo = init('App');
    git(repo, 'branch', 'unplanned');
    git(repo, 'branch', 'target');
    config('dev', { App: { branch: 'target', post_hooks: ['git checkout unplanned'] } });
    const result = run(workspace, 'switch', 'dev');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Checkout changed while running post_hooks/);
    assert.match(result.stderr, /manual-recovery-required/);
    assert.doesNotMatch(result.stdout, /completed successfully/);
    assert.equal(git(repo, 'branch', '--show-current'), 'unplanned');
});

test('force refuses a branch already in use by another worktree before clearing edits', t => {
    const { workspace, root, init, config, git, run } = fixture(t);
    const repo = init('App');
    git(repo, 'worktree', 'add', '-b', 'occupied', path.join(root, 'linked'));
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'local');
    config('dev', { App: { branch: 'occupied' } });
    for (const args of [['--dry-run'], []]) {
        const result = run(workspace, 'switch', 'dev', '--force', ...args);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /checked out in another worktree/);
    }
    assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'local');
});
