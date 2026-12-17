const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const cli = path.resolve(__dirname, '..', 'bin', 'codews.js');

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codews-release-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(home);
    fs.mkdirSync(workspace);
    const env = {
        ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'CodeWS Tests', GIT_AUTHOR_EMAIL: 'tests@example.invalid',
        GIT_COMMITTER_NAME: 'CodeWS Tests', GIT_COMMITTER_EMAIL: 'tests@example.invalid'
    };

    function git(cwd, ...args) {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env }).trim();
    }

    function commit(cwd, content) {
        fs.writeFileSync(path.join(cwd, 'tracked.txt'), content);
        git(cwd, 'add', 'tracked.txt');
        git(cwd, 'commit', '-m', content);
        return git(cwd, 'rev-parse', 'HEAD');
    }

    function init(name, parent = workspace) {
        const cwd = path.join(parent, name);
        fs.mkdirSync(cwd, { recursive: true });
        git(cwd, 'init', '-b', 'main');
        commit(cwd, 'original');
        return cwd;
    }

    function config(name, repos, dir = workspace, base) {
        const file = path.join(dir, '.codews', name + '.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ base, repos }));
        return file;
    }

    function run(cwd, ...args) {
        const result = spawnSync(process.execPath, [cli, ...args], {
            cwd, encoding: 'utf8', stdio: 'pipe', env, timeout: 30000
        });
        assert.ifError(result.error);
        return result;
    }

    function ok(cwd, ...args) {
        const result = run(cwd, ...args);
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return result.stdout;
    }

    return { root, home, workspace, git, commit, init, run, ok, config, env, cli };
}

module.exports = { fixture };
