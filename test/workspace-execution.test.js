const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../test-support/workspace');

// Instrument only the fixture's CLI and its Node workers, never the developer's Git configuration.
function instrument(f, source) {
    const preload = path.join(f.root, 'observe.cjs');
    fs.writeFileSync(preload, source);
    f.env.NODE_OPTIONS = '--require=' + JSON.stringify(preload);
}

test('--jobs limits simultaneous Git inspections and keeps a single status read per repository', t => {
    const f = fixture(t);
    for (const name of ['A', 'B', 'C', 'D']) f.init(name);
    const trace = path.join(f.root, 'trace');
    instrument(f, `
        const child = require('child_process');
        const append = line => require('fs').appendFileSync(${JSON.stringify(trace)}, line + '\\n');
        const execute = child.execFileSync;
        child.execFileSync = function(file, args, options) {
            if (args[0] !== 'status') return execute(file, args, options);
            append('start');
            // Hold both slots until they overlap, with a bounded wait.
            const until = Date.now() + 3000;
            while (require('fs').readFileSync(${JSON.stringify(trace)}, 'utf8').split('start').length < 3
                && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
            try { return execute(file, args, options); } finally { append('end'); }
        };
    `);
    const parallel = JSON.parse(f.ok(f.workspace, 'status', '--json', '--jobs', '2'));
    assert.deepEqual(parallel.repositories.map(repo => repo.name), ['A', 'B', 'C', 'D']);
    const timeline = fs.readFileSync(trace, 'utf8').trim().split('\n');
    assert.equal(timeline.length, 8);
    let active = 0;
    let peak = 0;
    for (const event of timeline) {
        active += event === 'start' ? 1 : -1;
        peak = Math.max(peak, active);
    }
    assert.equal(active, 0);
    assert.equal(peak, 2);
});

test('environment reset skips unrelated trees and fails closed on incomplete nested discovery', t => {
    const f = fixture(t);
    const app = f.init('App');
    const other = f.init('Other');
    const skip = path.join(other, 'node_modules');
    fs.mkdirSync(skip);
    const unreadable = path.join(app, 'vendor');
    fs.mkdirSync(unreadable);
    const marker = path.join(f.root, 'scanned');
    f.config('dev', { App: { path: 'App' } });
    fs.writeFileSync(path.join(app, 'tracked.txt'), 'keep');
    instrument(f, `
        const fs = require('fs');
        const read = fs.readdirSync;
        fs.readdirSync = function(dir, options) {
            if (dir === ${JSON.stringify(skip)}) fs.writeFileSync(${JSON.stringify(marker)}, 'visited');
            if (dir === ${JSON.stringify(unreadable)}) throw new Error('Denied for test');
            return read(dir, options);
        };
    `);
    const result = f.run(f.workspace, 'reset', '--hard', '-e', 'dev');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unable to scan/);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.readFileSync(path.join(app, 'tracked.txt'), 'utf8'), 'keep');
    const status = f.run(f.workspace, 'status', '--json');
    assert.equal(status.status, 1);
    assert.equal(JSON.parse(status.stdout).errors.length, 1);
});

test('one fetch per upstream, no implicit pull and no repeated fetch refspec', t => {
    const f = fixture(t);
    const source = f.init('source', f.root);
    f.git(source, 'checkout', '-b', 'feature');
    f.commit(source, 'new branch');
    f.git(source, 'checkout', 'main');
    f.git(f.workspace, 'clone', '-b', 'main', '--single-branch', source, 'App');
    const app = path.join(f.workspace, 'App');
    f.config('feature', { App: { branch: 'feature' } });
    const trace = path.join(f.root, 'commands');
    instrument(f, `
        const child = require('child_process');
        const execute = child.execFileSync;
        child.execFileSync = (file, args, options) => {
            require('fs').appendFileSync(${JSON.stringify(trace)}, args[0] + '\\n');
            return execute(file, args, options);
        };
    `);
    f.ok(f.workspace, 'switch', 'feature');
    f.ok(f.workspace, 'switch', 'feature');
    const calls = fs.readFileSync(trace, 'utf8').trim().split('\n');
    assert.equal(calls.filter(c => c === 'fetch').length, 2);
    assert.ok(!calls.includes('pull'));
    assert.equal(f.git(app, 'config', '--get-all', 'remote.origin.fetch').split('\n').length, 2);
    assert.equal(f.git(app, 'rev-parse', 'HEAD'), f.git(source, 'rev-parse', 'feature'));
});

test('a force cleanup error stops further destructive steps and reports the affected repository', t => {
    const f = fixture(t);
    const first = f.init('First');
    const second = f.init('Second');
    for (const dir of [first, second]) fs.writeFileSync(path.join(dir, 'tracked.txt'), 'local');
    f.config('dev', { First: { branch: 'main' }, Second: { branch: 'main' } });
    instrument(f, `
        const child = require('child_process');
        const execute = child.execFileSync;
        child.execFileSync = (file, args, options) => {
            if (args[0] === 'clean') throw new Error('clean blocked');
            return execute(file, args, options);
        };
    `);
    const result = f.run(f.workspace, 'switch', 'dev', '--force');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /clean blocked/);
    const report = JSON.parse(result.stderr.split('Switch recovery report:\n')[1]);
    assert.deepEqual(report.cleanup.map(item => [item.repoName, item.status]), [['First', 'failed']]);
    assert.equal(fs.readFileSync(path.join(second, 'tracked.txt'), 'utf8'), 'local');
});

test('force verifies a missing clone branch before discarding other work', t => {
    const f = fixture(t);
    const source = f.init('source', f.root);
    const first = f.init('First');
    fs.writeFileSync(path.join(first, 'tracked.txt'), 'keep');
    f.config('dev', { First: { branch: 'main' }, Second: { url: source, branch: 'absent' } });
    const result = f.run(f.workspace, 'switch', 'dev', '--force');
    assert.equal(result.status, 1);
    assert.equal(fs.readFileSync(path.join(first, 'tracked.txt'), 'utf8'), 'keep');
    assert.doesNotMatch(result.stdout, /\[FORCE\]/);
});

test('a clone failure never prints HTTP credentials in the command, Git output or JSON report', t => {
    const f = fixture(t);
    f.config('dev', { App: { url: 'https://user:example-secret@example.invalid/App.git?token=private', branch: 'main' } });
    instrument(f, `
        const child = require('child_process');
        const execute = child.execFileSync;
        child.execFileSync = (file, args, options) => {
            if (args[0] === 'clone') {
                const err = new Error('clone failed');
                err.stderr = 'cannot reach ' + args.at(-2);
                throw err;
            }
            return execute(file, args, options);
        };
    `);
    const result = f.run(f.workspace, 'switch', 'dev');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /https:\/\/example.invalid\/App.git/);
    assert.doesNotMatch(result.stdout + result.stderr, /example-secret|private/);
});

test('a later hook cannot cause rollback to delete new work in a previous clone', t => {
    const f = fixture(t);
    const source = f.init('source', f.root);
    f.init('Second');
    const first = path.join(f.workspace, 'First');
    const keep = path.join(first, 'keep.txt');
    f.config('dev', {
        First: { branch: 'main', url: source },
        Second: { branch: 'main', post_hooks: ['git invalid-test-command'] }
    });
    instrument(f, `
        const child = require('child_process');
        child.execSync = () => {
            require('fs').writeFileSync(${JSON.stringify(keep)}, 'later edit');
            throw new Error('simulated hook failure');
        };
    `);
    const result = f.run(f.workspace, 'switch', 'dev');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Removal withheld/);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'later edit');
    const recovery = JSON.parse(f.run(f.workspace, 'recover', '--apply').stdout);
    assert.equal(recovery.ok, false);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'later edit');
});
