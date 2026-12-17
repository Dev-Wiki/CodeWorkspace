const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const packageManifest = require('../package.json');
const packageLock = require('../package-lock.json');

test('package-lock top-level identity matches package.json', () => {
    assert.equal(packageLock.name, packageManifest.name);
    assert.equal(packageLock.version, packageManifest.version);
});

test('package-lock root package identity matches package.json', () => {
    const lockRoot = packageLock.packages[''];
    assert.equal(lockRoot.name, packageManifest.name);
    assert.equal(lockRoot.version, packageManifest.version);
    assert.equal(lockRoot.license, packageManifest.license);
});

test('package-lock root dependencies match package.json', () => {
    assert.deepEqual(packageLock.packages[''].dependencies, packageManifest.dependencies);
});

test('installed CLI metadata and --version agree with the manifest', () => {
    const bin = packageManifest.bin.codews;
    const root = packageLock.packages[''];
    assert.equal(path.normalize(root.bin.codews), path.normalize(bin));
    assert.deepEqual(root.engines, packageManifest.engines);
    const cli = path.resolve(__dirname, '..', bin);
    assert.equal(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).trim(),
        packageManifest.version);
});
