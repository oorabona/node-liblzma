import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDependencyFile, updateGroup } from './dependabot-merge.mjs';

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const releaseTools = ['release-it', '@oorabona/release-it-preset'];
const stableRange = /^[~^]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const exactVersion = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
const shaPattern = /^[a-f0-9]{40}$/;

function verifyVersions(before = {}, after = {}, group) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'Direct dependency names changed');
  for (const [name, version] of Object.entries(before)) {
    if (version === after[name]) continue;
    const old = stableRange.exec(version)?.slice(1).map(Number);
    const next = stableRange.exec(after[name])?.slice(1).map(Number);
    assert.ok(old && next && old[0] === next[0], `Unsupported version change for ${name}`);
    assert.equal(version.match(/^[~^]?/)[0], after[name].match(/^[~^]?/)[0], `Dependency range operator for ${name} changed`);
    if (group === 'security') assert.equal(old[1], next[1], `Expected a security patch for ${name}`);
    assert.ok(
      next[1] > old[1] || (next[1] === old[1] && next[2] >= old[2]),
      `Dependency ${name} was downgraded`
    );
    assert.ok(old[1] !== next[1] || old[2] !== next[2], `Dependency range for ${name} changed without an upgrade`);
  }
}

export function verifyPackageManifest(before, after) {
  const oldMetadata = { ...before };
  const newMetadata = { ...after };
  for (const field of dependencyFields) {
    verifyVersions(before[field], after[field]);
    delete oldMetadata[field];
    delete newMetadata[field];
  }
  assert.deepEqual(newMetadata, oldMetadata, 'Package metadata other than dependency ranges changed');
}

export function verifyWorkspace(before, after) {
  const { catalog, ...oldSettings } = before;
  const { catalog: newCatalog, ...newSettings } = after;
  assert.deepEqual(newSettings, oldSettings, 'Workspace configuration other than catalog versions changed');
  assert.equal(newSettings.minimumReleaseAge, 20_160, 'The 14-day release age policy must be active');
  assert.ok(
    (newSettings.minimumReleaseAgeExclude ?? []).every((entry) => exactVersion.test(entry)),
    'Release-age exemptions must name an exact package version'
  );
  verifyVersions(catalog, newCatalog);
}

function snapshotKey(lock, name, reference) {
  assert.equal(typeof reference, 'string', `Missing lockfile reference for ${name}`);
  const key = `${name}@${reference}`;
  if (Object.hasOwn(lock.snapshots, key)) return key;
  if (Object.hasOwn(lock.snapshots, reference)) return reference;
  throw new Error(`Missing lockfile snapshot for ${name}`);
}

function resolvedVersions(dependencies = {}) {
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, { version }]) => [name, version.split('(')[0]])
  );
}

export function verifyLocks(before, after, group) {
  assert.equal(before.length, 2, 'Expected pnpm tool and workspace lockfile documents');
  assert.equal(after.length, 2, 'Expected pnpm tool and workspace lockfile documents');
  assert.deepEqual(after[0], before[0], 'The locked package manager or configuration dependencies changed');
  const [oldLock, newLock] = [before[1], after[1]];
  assert.equal(oldLock.lockfileVersion, '9.0');
  assert.equal(newLock.lockfileVersion, oldLock.lockfileVersion);
  assert.deepEqual(newLock.settings, oldLock.settings, 'Lockfile settings changed');
  for (const [name, { resolution }] of Object.entries(newLock.packages)) {
    if (resolution?.integrity && Object.keys(resolution).length === 1) continue;
    assert.ok(Object.hasOwn(oldLock.packages, name), `Nonstandard package resolution for ${name} is new`);
    assert.deepEqual(resolution, oldLock.packages[name]?.resolution, `Nonstandard package resolution for ${name} changed`);
  }
  assert.deepEqual(Object.keys(newLock.importers).sort(), Object.keys(oldLock.importers).sort(), 'Lockfile importers changed');
  for (const [name, previous] of Object.entries(oldLock.importers)) {
    const proposed = newLock.importers[name];
    for (const field of dependencyFields) {
      verifyVersions(resolvedVersions(previous[field]), resolvedVersions(proposed[field]), group);
    }
  }

  const visited = new Map();
  function verifyReleaseDependency(name, beforeRef, afterRef) {
    const oldKey = snapshotKey(oldLock, name, beforeRef);
    const newKey = snapshotKey(newLock, name, afterRef);
    const packageId = oldKey.split('(')[0];
    assert.equal(newKey.split('(')[0], packageId, `Locked release dependency ${name} changed`);
    assert.ok(oldLock.packages[packageId]?.resolution, `Missing resolution for ${name}`);
    assert.deepEqual(newLock.packages[packageId], oldLock.packages[packageId], `Release resolution for ${name} changed`);
    const compared = visited.get(oldKey) ?? new Set();
    if (compared.has(newKey)) return;
    compared.add(newKey);
    visited.set(oldKey, compared);
    const oldSnapshot = oldLock.snapshots[oldKey];
    const newSnapshot = newLock.snapshots[newKey];
    assert.equal(Boolean(newSnapshot.optional), Boolean(oldSnapshot.optional), `Optional status for ${name} changed`);
    for (const field of dependencyFields) {
      const oldEdges = oldSnapshot[field] ?? {};
      const newEdges = newSnapshot[field] ?? {};
      assert.deepEqual(Object.keys(newEdges).sort(), Object.keys(oldEdges).sort(), `Release dependency edges for ${name} changed`);
      for (const [dep, ref] of Object.entries(oldEdges)) verifyReleaseDependency(dep, ref, newEdges[dep]);
    }
  }

  const oldTools = oldLock.importers['.'].devDependencies;
  const newTools = newLock.importers['.'].devDependencies;
  for (const tool of releaseTools) {
    assert.equal(newTools[tool]?.specifier, oldTools[tool]?.specifier, `Release dependency range for ${tool} changed`);
    verifyReleaseDependency(tool, oldTools[tool]?.version, newTools[tool]?.version);
  }
}

function readFileAt(sha, path) {
  return execFileSync('git', ['show', `${sha}:${path}`], { encoding: 'utf8' });
}

function readYamlDocuments(sha, path) {
  const input = readFileAt(sha, path);
  return JSON.parse(execFileSync('yq', ['eval-all', '-o=json', '[.]', '-'], { input, encoding: 'utf8' }));
}

function verifyCandidate(base, head, group) {
  assert.ok(shaPattern.test(base) && shaPattern.test(head), 'Expected two complete commit SHAs');
  const paths = execFileSync('git', ['diff', '--name-only', '-z', base, head], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  assert.ok(paths.every(isDependencyFile), 'Unexpected file in automated dependency update');
  assert.ok(base === head || paths.includes('pnpm-lock.yaml'), 'The workspace lockfile must change');
  for (const path of paths.filter((name) => name.endsWith('package.json'))) {
    verifyPackageManifest(JSON.parse(readFileAt(base, path)), JSON.parse(readFileAt(head, path)));
  }
  const before = readYamlDocuments(base, 'pnpm-workspace.yaml');
  const after = readYamlDocuments(head, 'pnpm-workspace.yaml');
  assert.equal(before.length, 1, 'Expected one base workspace configuration');
  assert.equal(after.length, 1, 'Expected one candidate workspace configuration');
  verifyWorkspace(before[0], after[0]);
  verifyLocks(readYamlDocuments(base, 'pnpm-lock.yaml'), readYamlDocuments(head, 'pnpm-lock.yaml'), group);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, head, ref] = process.argv;
  const group = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? 'compatible' : updateGroup(ref);
  if (group) {
    verifyCandidate(base, head, group);
    appendFileSync(process.env.GITHUB_OUTPUT, 'check_age=true\n');
  } else {
    console.log('The dependency policy does not apply to this pull request.');
  }
}
