const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../test-support/workspace');

test('local .codews root survives ./ paths and duplicate final directory names', t => {
    const { workspace, root, init, config, ok } = fixture(t);
    const app = init('App');
    const other = init('App', root);
    config('dev', { App: { path: './App', branch: 'main' } });
    for (const repo of [app, other]) fs.writeFileSync(path.join(repo, 'tracked.txt'), 'edits');
    const out = ok(app, 'switch', 'dev', '--force');
    assert.match(out, /Switch completed/);
    assert.equal(fs.readFileSync(path.join(app, 'tracked.txt'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(other, 'tracked.txt'), 'utf8'), 'edits');
    config('multi', { Other: { path: 'platform/App' }, App: { path: 'App' } });
    assert.ok(ok(app, 'show', 'multi').includes('Root: ' + workspace + '\n'));
});

test('global inference checks the full path, normalized segments and ambiguity', t => {
    const { home, workspace, init, config, run, ok } = fixture(t);
    const app = init('modules/App');
    const subdir = path.join(app, 'src');
    fs.mkdirSync(subdir);
    config('dev', { Other: { path: 'elsewhere/group/App' }, App: { path: './modules/App/' } }, home);
    assert.ok(ok(subdir, 'show', 'dev').includes('Root: ' + workspace + '\n'));
    config('ambiguous', { One: { path: 'App' }, Two: { path: 'modules/App' } }, home);
    const result = run(subdir, 'switch', 'ambiguous', '--force');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Ambiguous workspace root/);
});

test('nested list uses the same shadowing and ancestor search as config lookup', t => {
    const { home, workspace, init, config, ok } = fixture(t);
    const child = init('Child');
    config('project/a', { A: { branch: 'global' } }, home);
    config('project/b', { A: { branch: 'local' } }, workspace);
    config('project/a', { A: { branch: 'closest' } }, child);
    const result = ok(child, 'list', 'project');
    assert.equal(result.split(' [Local]').length - 1, 2);
    assert.doesNotMatch(result, /\[Global\]/);
    assert.match(ok(child, 'show', 'project/a'), /closest/);
    assert.match(ok(child, 'show', 'project/b'), /local/);
});

test('empty --env never falls back to a recursive mutation or informational status', t => {
    const { workspace, init, run } = fixture(t);
    const repo = init('local');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'keep');
    for (const args of [['reset', '--hard', '-e', ''], ['pull', '--force', '--env='],
        ['status', '-e', '   '], ['snapshot', '-e', ''], ['switch', '../dev']]) {
        const result = run(workspace, ...args);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Invalid environment name/);
    }
    assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'keep');
});

test('invalid and empty resolved configurations fail before force or hooks', t => {
    const { workspace, init, config, run } = fixture(t);
    const repo = init('App');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'keep');
    const invalid = [
        {}, [], { App: null }, { App: { path: '' } }, { App: { depth: -1 } },
        { App: { branch: 'not a branch' } }, { App: { url: 1 } },
        { App: { depth: '2' } }, { App: { branch: 'main', post_hooks: 'command' } },
        { App: { ignore: 'true' } }, { App: { commit: 'a' } },
        { App: { branch: 'main' }, Alias: { path: './App', branch: 'main' } },
        { App: { branch: 'main' }, Missing: { branch: 'main' } }
    ];
    for (const repos of invalid) {
        config('bad', repos);
        const result = run(workspace, 'switch', 'bad', '--force');
        assert.equal(result.status, 1, JSON.stringify(repos));
        assert.doesNotMatch(result.stdout, /\[FORCE\]|Switch completed/);
    }
    config('empty', {});
    assert.equal(run(workspace, 'status', '-e', 'empty').status, 1);
    assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'keep');
});

test('validation keeps base lookups in the config tree and tolerates nested namespaces', t => {
    const { root, workspace, init, config, ok, run } = fixture(t);
    init('App');
    config('base', { App: { branch: 'main' } });
    config('project/dev', {}, workspace, '../base');
    const result = JSON.parse(ok(workspace, 'validate', 'project/dev', '--json'));
    assert.equal(result.ok, true);
    assert.equal(result.repositories[0].target, 'main');
    assert.equal(result.repositories[0].needsFetch, false);
    config('outside', { X: { branch: 'main' } }, root);
    config('bad', {}, workspace, '../../.codews/outside');
    assert.match(run(workspace, 'validate', 'bad').stderr, /outside .codews/);
    config('typo', { App: { branch: 'invalid branch' } });
    assert.equal(run(workspace, 'validate', 'typo').status, 1);
    config('missing', { Missing: { branch: 'main', url: 'https://example.invalid/App.git' } });
    assert.match(ok(workspace, 'validate', 'missing'), /requires remote verification/);
});

test('switch options and concurrency limits reject invalid combinations before mutation', t => {
    const { workspace, init, config, run } = fixture(t);
    const app = init('App');
    const tracked = path.join(app, 'tracked.txt');
    fs.writeFileSync(tracked, 'keep');
    config('dev', { App: { branch: 'main' } });
    for (const options of [['--stash', '--force'], ['--targeted', '--full'],
        ['--jobs', '0'], ['--jobs', '33'], ['--jobs', '1.5'], ['--jobs', '4x']]) {
        const result = run(workspace, 'switch', 'dev', ...options);
        assert.equal(result.status, 1);
        assert.doesNotMatch(result.stdout, /\[FORCE\]/);
    }
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'keep');
});
