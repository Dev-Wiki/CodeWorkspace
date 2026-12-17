const fs = require('fs');
const path = require('path');
const os = require('os');

function environmentFile(name) {
    if (typeof name !== 'string' || !name.trim() || /[\0\r\n]/.test(name)
        || path.win32.isAbsolute(name) || /^[a-z]:/i.test(name)
        || name.split(/[/\\]/).some(part => !part.trim() || part === '.' || part === '..')
        || name === '.json') {
        throw new Error('Invalid environment name. Use a non-empty name or namespace/name.');
    }
    const normalized = name.replace(/\\/g, '/');
    return normalized.endsWith('.json') ? normalized : normalized + '.json';
}

function* configDirectories() {
    const globalDir = path.join(os.homedir(), '.codews');
    let current = process.cwd();
    while (true) {
        const directory = path.join(current, '.codews');
        if (directory !== globalDir) yield { directory, scope: 'Local', workspaceRoot: current };
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    yield { directory: globalDir, scope: 'Global', workspaceRoot: process.cwd() };
}

function loadConfig(envName) {
    const filename = environmentFile(envName);
    for (const { directory, scope, workspaceRoot } of configDirectories()) {
        const configPath = path.join(directory, filename);
        if (fs.existsSync(configPath)) return { configPath, workspaceRoot, scope, directory };
    }
    return null;
}

function getResolvedWorkspace(configResult) {
    const workspace = resolveWorkspace(configResult, []);
    if (Object.keys(workspace.repos).length === 0) {
        throw new Error(`No repositories selected in ${configResult.configPath}. Check "repos" and "ignore".`);
    }
    return { ...workspace, scope: configResult.scope };
}

function formatInheritanceChain(configPaths) {
    const chainRoot = path.dirname(configPaths[0]);
    return configPaths
        .map(configPath => path.relative(chainRoot, configPath).replace(/\\/g, '/'))
        .join(' -> ');
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value) {
    return typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/.test(value);
}

function validateRepositoryConfig(repoName, config, source) {
    const label = `${source}: repos.${repoName}`;
    if (!isText(repoName) || !isObject(config)) throw new Error(`${label} must be a named object.`);
    for (const field of ['path', 'url', 'branch', 'commit']) {
        if (Object.hasOwn(config, field) && !isText(config[field])) {
            throw new Error(`${label}.${field} must be a non-empty string.`);
        }
    }
    if (config.branch && (config.branch.startsWith('-') || config.branch === 'HEAD'
        || config.branch.includes('@{'))) throw new Error(`${label}.branch is invalid.`);
    if (config.commit && !/^[0-9a-f]{4,64}$/i.test(config.commit)) {
        throw new Error(`${label}.commit must be a hexadecimal Git commit ID (4-64 digits).`);
    }
    if (config.depth !== undefined && (!Number.isSafeInteger(config.depth) || config.depth < 0)) {
        throw new Error(`${label}.depth must be a non-negative integer.`);
    }
    if (config.ignore !== undefined && typeof config.ignore !== 'boolean') {
        throw new Error(`${label}.ignore must be a boolean.`);
    }
    if (config.post_hooks !== undefined && (!Array.isArray(config.post_hooks)
        || !config.post_hooks.every(hook => typeof hook === 'string' && hook.trim() && !hook.includes('\0')))) {
        throw new Error(`${label}.post_hooks must be an array of non-empty commands.`);
    }
}

function resolveWorkspace(configResult, configStack) {
    const { configPath, workspaceRoot, directory } = configResult;
    const resolvedConfigPath = fs.realpathSync(configPath);
    if (directory) {
        const relative = path.relative(fs.realpathSync(directory), resolvedConfigPath);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
            throw new Error(`Config outside .codews directory: ${configPath}`);
        }
    }
    const cycleStart = configStack.indexOf(resolvedConfigPath);
    if (cycleStart !== -1) {
        const cycle = [...configStack.slice(cycleStart), resolvedConfigPath];
        throw new Error(`Circular base config inheritance: ${formatInheritanceChain(cycle)}`);
    }

    const nextConfigStack = [...configStack, resolvedConfigPath];
    const text = fs.readFileSync(resolvedConfigPath, 'utf8');
    let raw;
    try {
        raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (err) {
        // Some JSON parser messages quote input, including credentials.
        const position = /position \d+/.exec(err.message);
        throw new Error(`Invalid JSON in ${configPath}${position ? ' at ' + position[0] : ''}.`);
    }
    if (!isObject(raw) || (raw.repos !== undefined && !isObject(raw.repos))) {
        throw new Error(`${configPath}: configuration and repos must be objects.`);
    }
    for (const field of ['base', 'name']) {
        if (raw[field] !== undefined && !isText(raw[field])) {
            throw new Error(`${configPath}: ${field} must be a non-empty string.`);
        }
    }
    const resolvedRepos = new Map();
    if (raw.base) {
        const filename = raw.base.endsWith('.json') ? raw.base : raw.base + '.json';
        const basePath = path.resolve(path.dirname(resolvedConfigPath), filename);
        if (!fs.existsSync(basePath)) {
            const chain = formatInheritanceChain([...nextConfigStack, basePath]);
            throw new Error(`Base config not found: ${basePath}. Inheritance chain: ${chain}`);
        }
        const base = resolveWorkspace({ ...configResult, configPath: basePath }, nextConfigStack);
        for (const [name, repo] of Object.entries(base.repos)) resolvedRepos.set(name, repo);
    }
    for (const [name, repo] of Object.entries(raw.repos || {})) {
        validateRepositoryConfig(name, repo, configPath);
        if (repo.ignore) resolvedRepos.delete(name);
        else resolvedRepos.set(name, { ...resolvedRepos.get(name), ...repo });
    }
    return {
        name: raw.name || path.basename(resolvedConfigPath, '.json'),
        workspaceRoot,
        repos: Object.fromEntries(resolvedRepos)
    };
}

function scanDir(baseDir, currentPath = '') {
    const results = [];
    const targetDir = path.join(baseDir, currentPath);
    if (!fs.existsSync(targetDir)) return results;
    for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
        const relative = path.join(currentPath, entry.name);
        if (entry.isDirectory()) results.push(...scanDir(baseDir, relative));
        else if (entry.isFile() && entry.name.endsWith('.json')) {
            results.push(relative.replace(/\\/g, '/').slice(0, -5));
        }
    }
    return results;
}

function listConfigs() {
    const configs = new Map();
    for (const { directory, scope } of configDirectories()) {
        for (const name of scanDir(directory)) {
            if (!configs.has(name)) configs.set(name, { name, scope, path: path.join(directory, name + '.json') });
        }
    }
    return [...configs.values()];
}

function writeSnapshot(snapshot, root, name, output) {
    if (name !== undefined && output !== undefined) throw new Error('Choose a name or --output, not both.');
    let filename;
    if (name !== undefined) {
        const parts = ['.codews', ...environmentFile(name).split('/')];
        const leaf = parts.pop();
        let dir = fs.realpathSync(root);
        for (const part of parts) {
            dir = path.join(dir, part);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Unsafe snapshot directory: ${dir}`);
        }
        filename = path.join(dir, leaf);
    } else if (output !== undefined) {
        if (!isText(output)) throw new Error('Expected a file path for --output.');
        filename = path.resolve(output);
    }
    const json = JSON.stringify(snapshot, null, 2);
    if (!filename) return console.log(json);
    fs.writeFileSync(filename, json + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Saved snapshot: ${filename}`);
}

function diffWorkspaces(left, right, display) {
    function comparable(repo, name) {
        return {
            path: path.normalize(repo.path || name),
            branch: repo.branch || null,
            commit: repo.commit?.toLowerCase() || null,
            url: repo.url || null,
            depth: repo.depth ?? (repo.commit ? 0 : 1),
            post_hooks: repo.post_hooks || []
        };
    }
    const changes = [];
    for (const name of new Set([...Object.keys(left.repos), ...Object.keys(right.repos)])) {
        const before = Object.hasOwn(left.repos, name) ? comparable(left.repos[name], name) : null;
        const after = Object.hasOwn(right.repos, name) ? comparable(right.repos[name], name) : null;
        const fields = {};
        for (const key of Object.keys(before || after)) {
            if (JSON.stringify(before?.[key]) === JSON.stringify(after?.[key])) continue;
            const format = repo => {
                if (!repo) return null;
                if (key === 'post_hooks') return repo[key].length;
                if (key === 'url' && repo.url) return display(repo.url);
                return repo[key];
            };
            fields[key] = { before: format(before), after: format(after) };
        }
        if (Object.keys(fields).length) {
            changes.push({ name, type: !before ? 'added' : !after ? 'removed' : 'changed', fields });
        }
    }
    return { from: left.name, to: right.name, changes };
}

module.exports = { loadConfig, getResolvedWorkspace, listConfigs, writeSnapshot, diffWorkspaces };
