const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../test-support/workspace');

test('dry-run previews tracked and ignored cleanup and cloning without changing files, refs or hooks', t => {
    const { home, root, workspace, init, commit, git, ok, run, config } = fixture(t);
    const source = init('source', root);
    const repo = path.join(workspace, 'App');
    git(workspace, 'clone', source, repo);
    const head = git(repo, 'rev-parse', 'HEAD');
    commit(source, 'remote');
    const tracked = path.join(repo, 'tracked.txt');
    fs.writeFileSync(tracked, 'keep');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'cache\n');
    fs.writeFileSync(path.join(repo, 'cache'), 'keep too');
    config('dev', {
        App: { branch: 'main', post_hooks: ['git tag unexpected'] },
        Other: { url: source, branch: 'main' }
    });
    const before = fs.readFileSync(path.join(repo, '.git', 'index'));
    const blocked = run(workspace, 'switch', 'dev', '--dry-run');
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /blocked/);
    const preview = JSON.parse(ok(workspace, 'switch', 'dev', '--force', '--dry-run', '--json'));
    assert.equal(preview.ok, true);
    const [app, other] = preview.repositories;
    assert.equal(app.current.head, head);
    assert.equal(app.current.dirty, true);
    assert.equal(app.cleanup, 'reset and clean');
    assert.match(app.removals.join(' '), /cache/);
    assert.equal(app.hooks, 1);
    assert.equal(other.action, 'clone');
    assert.ok(ok(workspace, 'switch', 'dev', '--stash', '--dry-run').includes('stash'));
    assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'index')), before);
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(repo, 'cache'), 'utf8'), 'keep too');
    assert.equal(git(repo, 'rev-parse', 'origin/main'), head);
    assert.equal(git(repo, 'tag', '--list'), '');
    assert.equal(git(repo, 'stash', 'list'), '');
    assert.equal(fs.existsSync(path.join(workspace, 'Other')), false);
    assert.equal(fs.existsSync(path.join(home, '.codews')), false);
});

test('snapshot round-trips full pinned HEADs, including detached and nested clones', t => {
    const { root, workspace, init, git, commit, config, ok } = fixture(t);
    const parentSource = init('parent-source', root);
    const childSource = init('child-source', root);
    const main = path.join(workspace, 'Main');
    const child = path.join(main, 'vendor', 'lib');
    git(workspace, 'clone', parentSource, main);
    git(workspace, 'clone', childSource, child);
    git(child, 'checkout', '--detach');
    config('dev', {
        Lib: { path: 'Main/vendor/lib', branch: 'main' },
        Main: { branch: 'main', post_hooks: ['git tag never-export'] }
    });
    const pinned = JSON.parse(ok(workspace, 'snapshot', '-e', 'dev'));
    assert.deepEqual(pinned.repos.Main, { commit: git(main, 'rev-parse', 'HEAD'), path: 'Main', url: parentSource });
    assert.deepEqual(pinned.repos.Lib, { commit: git(child, 'rev-parse', 'HEAD'), path: 'Main/vendor/lib', url: childSource });
    ok(workspace, 'snapshot', 'locked', '-e', 'dev');
    commit(parentSource, 'next');
    commit(childSource, 'next');
    const target = path.join(root, 'restore');
    fs.mkdirSync(path.join(target, '.codews'), { recursive: true });
    fs.copyFileSync(path.join(workspace, '.codews', 'locked.json'), path.join(target, '.codews', 'locked.json'));
    ok(target, 'switch', 'locked');
    const status = JSON.parse(ok(target, 'status', '-e', 'locked', '--json'));
    assert.equal(status.ok, true);
    assert.deepEqual(status.repositories.map(repo => repo.head), [pinned.repos.Lib.commit, pinned.repos.Main.commit]);
    assert.ok(status.repositories.every(repo => !repo.dirty && !repo.branch && repo.matches));
});

test('snapshot never overwrites, refuses unsafe names and reports uncommitted changes', t => {
    const { workspace, init, git, run, ok } = fixture(t);
    const app = init('App');
    fs.writeFileSync(path.join(app, 'file'), 'untracked');
    git(app, 'remote', 'add', 'origin', 'https://user:example-secret@example.invalid/App.git?token=secret');
    const result = run(workspace, 'snapshot');
    assert.equal(result.status, 0);
    assert.match(result.stderr, /local changes/);
    assert.equal(JSON.parse(result.stdout).repos.App.url, 'https://example.invalid/App.git');
    assert.doesNotMatch(result.stdout, /secret/);
    ok(workspace, 'snapshot', 'group/save');
    const file = path.join(workspace, '.codews', 'group', 'save.json');
    const initial = fs.readFileSync(file, 'utf8');
    assert.equal(run(workspace, 'snapshot', 'group/save').status, 1);
    assert.equal(run(workspace, 'snapshot', '-o', file).status, 1);
    assert.equal(run(workspace, 'snapshot', '../outside').status, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), initial);
    ok(workspace, 'snapshot', '-o', 'pinned.json');
    assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, 'pinned.json'))).repos.App.commit,
        git(app, 'rev-parse', 'HEAD'));
});

test('diff compares effective inherited repo targets and omits raw credentials and hooks', t => {
    const { workspace, config, ok } = fixture(t);
    config('base', {
        App: { branch: 'main', url: 'https://user:secret@example.invalid/repo', post_hooks: ['echo secret'] },
        Removed: { branch: 'main' }
    });
    config('same', {}, workspace, 'base');
    config('feature', {
        App: { branch: 'feature', post_hooks: ['echo new_secret'], url: 'https://user:secret@example.invalid/new' },
        Removed: { ignore: true }, Added: { commit: '1234567' }
    }, workspace, 'base');
    const json = ok(workspace, 'diff', 'base', 'feature', '--json');
    assert.doesNotMatch(json, /secret|echo/);
    const { changes } = JSON.parse(json);
    assert.deepEqual(changes.map(item => item.type), ['changed', 'removed', 'added']);
    assert.deepEqual(changes[0].fields.branch, { before: 'main', after: 'feature' });
    assert.ok(changes[0].fields.post_hooks);
    assert.match(ok(workspace, 'diff', 'base', 'same'), /0 differences/);
});

test('parallel status returns ordered JSON including dirty, upstream, missing and failed entries', t => {
    const { root, workspace, init, git, commit, config, run } = fixture(t);
    const source = init('source', root);
    const repo = path.join(workspace, 'Behind');
    git(workspace, 'clone', source, repo);
    const current = git(repo, 'rev-parse', 'HEAD');
    const other = init('Other');
    const pin = git(other, 'rev-parse', 'HEAD').slice(0, 8);
    commit(source, 'update');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'keep');
    fs.mkdirSync(path.join(workspace, 'Broken'));
    config('dev', { Other: { commit: pin }, Missing: { branch: 'main' },
        Broken: { branch: 'main' }, Behind: { branch: 'main' } });
    const args = ['status', '--fetch', '--json', '-e', 'dev'];
    const parallel = run(workspace, ...args, '--jobs', '3');
    const serial = run(workspace, '--jobs', '1', ...args);
    assert.equal(parallel.status, 1);
    assert.equal(serial.status, 1);
    assert.deepEqual(JSON.parse(parallel.stdout), JSON.parse(serial.stdout));
    const { repositories, ok } = JSON.parse(parallel.stdout);
    assert.equal(ok, false);
    assert.deepEqual(repositories.map(item => item.name), ['Other', 'Missing', 'Broken', 'Behind']);
    assert.equal(repositories[0].matches, true);
    assert.equal(repositories[1].missing, true);
    assert.match(repositories[2].error, /valid Git worktree root/);
    assert.equal(repositories[3].upstream.behind, 1);
    assert.equal(repositories[3].dirty, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), current);
    const failure = run(workspace, 'status', '--json', '-e', 'nonexistent');
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).ok, false);
});

test('status verifies a short pin as an unambiguous object, not a string prefix', t => {
    const { workspace, init, git, config, run, ok } = fixture(t);
    const repo = init('App');
    const head = git(repo, 'rev-parse', 'HEAD');
    config('pin', { App: { commit: head.slice(0, 10).toUpperCase() } });
    assert.equal(JSON.parse(ok(workspace, 'status', '-e', 'pin', '--json')).ok, true);
    config('partial', { App: { commit: head[0] } });
    assert.equal(run(workspace, 'status', '-e', 'partial', '--json').status, 1);
    const other = git(repo, 'rev-parse', 'HEAD:tracked.txt');
    config('blob', { App: { commit: other } });
    assert.equal(run(workspace, 'validate', 'blob').status, 1);
});
