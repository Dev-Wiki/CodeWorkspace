const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.join(__dirname, '..', 'bin', 'codews.js');

function git(cwd, ...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function codews(cwd, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
}

function commit(repo, subject) {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), subject);
    git(repo, 'add', 'tracked.txt');
    git(repo, '-c', 'user.name=CodeWS Tests', '-c', 'user.email=codews@example.invalid', 'commit', '-m', subject);
    return git(repo, 'rev-parse', 'HEAD');
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codews-show-status-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    const configDir = path.join(workspace, '.codews');
    fs.mkdirSync(configDir, { recursive: true });
    const source = path.join(root, 'source');
    git(root, 'init', '-b', 'main', source);
    const initial = commit(source, 'initial local version');
    function clone(name) {
        const repo = path.join(workspace, name);
        git(workspace, 'clone', '--origin', 'team', source, repo);
        return repo;
    }
    function config(name, data) {
        fs.writeFileSync(path.join(configDir, name + '.json'), JSON.stringify(data));
    }
    return { workspace, source, initial, clone, config };
}

test('show prints a shareable resolved clone list and adds actual local HEAD only with --detail', t => {
    const { workspace, source, initial, clone, config } = fixture(t);
    const app = clone('App');
    git(app, 'checkout', '-b', 'local-work');
    fs.mkdirSync(path.join(app, 'nested'));
    commit(source, 'only on remote');
    config('base', { repos: {
        App: { url: 'https://user:example-secret@example.invalid/App.git', branch: 'main' },
        Child: { url: 'git@example.invalid:team/child.git', path: 'App/nested', branch: 'release' },
        Pinned: { commit: initial }
    } });
    config('project', { base: 'base', repos: { App: { branch: 'stable' } } });

    const summary = codews(workspace, 'show', 'project');
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /URL:\s+https:\/\/example.invalid\/App.git\s+Branch:\s+stable\s+Path:\s+App/);
    assert.match(summary.stdout, /git@example.invalid:team\/child.git\s+Branch:\s+release\s+Path:\s+App\/nested/);
    assert.doesNotMatch(summary.stdout, /example-secret|Local HEAD|Pinned:|initial local version/);
    assert.ok(!summary.stdout.includes(initial.slice(0, 7)));

    const detail = codews(app, 'show', 'project', '--detail');
    assert.equal(detail.status, 0, detail.stderr);
    const short = git(app, 'rev-parse', '--short', 'HEAD');
    assert.match(detail.stdout, new RegExp(`Local HEAD: local-work\\s+${short}\\s+\\d{4}-\\d{2}-\\d{2}\\s+initial local version`));
    assert.match(detail.stdout, /Path:\s+App\/nested\s+Local HEAD: Not cloned/);
    assert.ok(detail.stdout.includes(initial));
    assert.doesNotMatch(detail.stdout, /only on remote|example-secret/);
    assert.equal(git(app, 'rev-parse', 'team/main'), initial);
    git(app, 'checkout', '--detach');
    assert.match(codews(workspace, 'show', 'project', '--detail').stdout, /Local HEAD: Detached\s+\w+\s+/);
});

test('status --fetch compares each current upstream without merging or discarding edits', t => {
    const { workspace, source, initial, clone, config } = fixture(t);
    const behind = clone('Behind');
    git(behind, 'branch', '-m', 'local-work');
    fs.writeFileSync(path.join(behind, 'tracked.txt'), 'keep staged');
    git(behind, 'add', 'tracked.txt');
    fs.writeFileSync(path.join(behind, 'tracked.txt'), 'keep unstaged');
    const diverged = clone('Diverged');
    const local = commit(diverged, 'local-only change');
    const latest = commit(source, 'remote update');
    const ahead = clone('Ahead');
    commit(ahead, 'outgoing change');
    clone('Same');

    config('selected', { repos: { Behind: { branch: 'main' } } });
    const offline = codews(workspace, 'status', '-e', 'selected');
    assert.equal(offline.status, 1);
    assert.doesNotMatch(offline.stdout, /Upstream:/);
    assert.equal(git(behind, 'rev-parse', 'team/main'), initial);

    const selected = codews(workspace, 'status', '-e', 'selected', '--fetch');
    assert.equal(selected.status, 1);
    assert.match(selected.stdout, /Behind.*\[DIRTY\].*Branch: local-work \(Expected: main\).*team\/main behind 1/);
    assert.doesNotMatch(selected.stdout, /Diverged/);
    assert.equal(git(diverged, 'rev-parse', 'team/main'), initial);

    const result = codews(workspace, 'status', '--fetch');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Behind.*\[DIRTY\].*team\/main behind 1/);
    assert.match(result.stdout, /Ahead.*team\/main ahead 1/);
    assert.match(result.stdout, /Diverged.*team\/main diverged \(ahead 1, behind 1\)/);
    assert.match(result.stdout, /Same.*team\/main up to date/);
    assert.equal(git(diverged, 'rev-parse', 'HEAD'), local);
    assert.equal(git(behind, 'rev-parse', 'team/main'), latest);
    assert.equal(git(behind, 'rev-parse', 'HEAD'), initial);
    assert.equal(git(behind, 'branch', '--show-current'), 'local-work');
    assert.equal(git(behind, 'show', ':tracked.txt'), 'keep staged');
    assert.equal(fs.readFileSync(path.join(behind, 'tracked.txt'), 'utf8'), 'keep unstaged');
});

test('failed fetch preserves local status, reports failure and continues past inapplicable repositories', t => {
    const { workspace, source, initial, clone, config } = fixture(t);
    const broken = clone('Broken');
    git(broken, 'remote', 'set-url', 'team', path.join(workspace, 'nonexistent'));
    const detached = clone('Detached');
    git(detached, 'checkout', '--detach');
    const untracked = clone('NoUpstream');
    git(untracked, 'branch', '--unset-upstream');
    clone('Good');
    commit(source, 'new remote commit');
    config('check', { repos: {
        Broken: { branch: 'main' }, Detached: { commit: initial },
        NoUpstream: { branch: 'main' }, Missing: { branch: 'main' }, Good: { branch: 'main' }
    } });

    const result = codews(workspace, 'status', '--fetch', '-e', 'check');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Broken.*\[CLEAN\].*Upstream:.*\[ERROR\]/);
    assert.doesNotMatch(result.stdout, /Broken.*up to date/);
    assert.match(result.stdout, /Detached.*Commit:.*N\/A \(detached HEAD\)/);
    assert.match(result.stdout, /NoUpstream.*N\/A \(no upstream\)/);
    assert.match(result.stdout, /Missing.*\[MISSING\]/);
    assert.match(result.stdout, /Good.*team\/main behind 1/);
    assert.equal(codews(workspace, 'status', '--fetch').status, 1);
});
