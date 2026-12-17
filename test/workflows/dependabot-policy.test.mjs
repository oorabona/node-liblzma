import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  verifyLocks,
  verifyPackageManifest,
  verifyWorkspace,
} from '../../scripts/dependabot-policy.mjs';

const manifest = {
  private: true,
  packageManager: 'pnpm@12.24.0',
  scripts: { test: 'node --test' },
  devDependencies: { vitest: '^5.1.2' },
};
const workspace = {
  catalog: { vitest: '^5.1.2' },
  minimumReleaseAge: 20_160,
  minimumReleaseAgeExclude: ['node-gyp@13.2.0'],
};

test('allow compatible version changes and an unchanged exact age exception', () => {
  verifyPackageManifest(manifest, { ...manifest, devDependencies: { vitest: '^5.2.0' } });
  verifyWorkspace(workspace, { ...workspace, catalog: { vitest: '^5.1.3' } });
  const prerelease = { ...workspace, minimumReleaseAgeExclude: ['example@1.2.3-rc.1'] };
  verifyWorkspace(prerelease, prerelease);
});

test('reject major updates and downgrades to declared versions', () => {
  assert.throws(
    () => verifyPackageManifest(manifest, { ...manifest, devDependencies: { vitest: '^6.0.0' } }),
    /Unsupported version change for vitest/
  );
  assert.throws(
    () => verifyWorkspace(workspace, { ...workspace, catalog: { vitest: '^5.1.1' } }),
    /downgraded/
  );
});

test('reject changes to scripts and package managers', () => {
  for (const change of [{ scripts: {} }, { packageManager: 'pnpm@12.25.0' }]) {
    assert.throws(
      () => verifyPackageManifest(manifest, { ...manifest, ...change }),
      /Package metadata/
    );
  }
});

test('reject a widened dependency range even with a version upgrade', () => {
  assert.throws(
    () => verifyPackageManifest({ ...manifest, devDependencies: { vitest: '5.1.1' } }, manifest),
    /range operator for vitest changed/
  );
});

test('reject changes to age exclusions, registries and wildcard exemptions', () => {
  for (const change of [
    { minimumReleaseAgeExclude: ['node-gyp@13.2.0', 'vitest@5.1.3'] },
    { minimumReleaseAge: 1 },
    { registry: 'https://example.com' },
  ]) {
    assert.throws(
      () => verifyWorkspace(workspace, { ...workspace, ...change }),
      /Workspace configuration/
    );
  }
  const wildcard = { ...workspace, minimumReleaseAgeExclude: ['node-gyp'] };
  assert.throws(() => verifyWorkspace(wildcard, wildcard), /an exact package version/);
});

function lockFixture() {
  return [
    { lockfileVersion: '9.0', importers: { '.': { dependencies: { pnpm: '12.24.0' } } } },
    {
      lockfileVersion: '9.0',
      settings: { autoInstallPeers: true },
      importers: {
        '.': {
          devDependencies: {
            'release-it': { specifier: '^20.0.0', version: '20.0.0' },
            '@oorabona/release-it-preset': { specifier: '1.0.0', version: '1.0.0' },
          },
        },
      },
      packages: {
        'release-it@20.0.0': { resolution: { integrity: 'release-tool' } },
        '@oorabona/release-it-preset@1.0.0': { resolution: { integrity: 'release-preset' } },
        'magicast@1.2.0': { resolution: { integrity: 'transitive-v1' } },
        'magicast@1.2.1': { resolution: { integrity: 'transitive-v2' } },
      },
      snapshots: {
        'release-it@20.0.0': { dependencies: { magicast: '1.2.0' } },
        '@oorabona/release-it-preset@1.0.0': {},
        'magicast@1.2.0': {},
        'magicast@1.2.1': {},
      },
    },
  ];
}

test('preserve both lockfile documents and every dependency of the release tooling', () => {
  const before = lockFixture();
  const after = structuredClone(before);
  after[1].snapshots['some-dev-package@1.0.1'] = {};
  verifyLocks(before, after);

  after[1].snapshots['release-it@20.0.0'].dependencies.magicast = '1.2.1';
  assert.throws(() => verifyLocks(before, after), /Locked release dependency magicast changed/);

  const managerChange = structuredClone(before);
  managerChange[0].importers['.'].dependencies.pnpm = '12.25.0';
  assert.throws(() => verifyLocks(before, managerChange), /locked package manager/);
  assert.throws(
    () => verifyLocks(before, [before[1]]),
    /Expected pnpm tool and workspace lockfile documents/
  );
});

test('reject a lockfile-only minor for a direct dependency in a security group', () => {
  const before = lockFixture();
  before[1].importers['.'].devDependencies.vitest = { specifier: '^5.1.2', version: '5.1.2' };
  const after = structuredClone(before);
  after[1].importers['.'].devDependencies.vitest.version = '5.1.3';
  verifyLocks(before, after, 'security');
  after[1].importers['.'].devDependencies.vitest.version = '5.2.0';
  assert.throws(
    () => verifyLocks(before, after, 'security'),
    /Expected a security patch for vitest/
  );
});

test('accept a patch of the locked minor when the declared range was behind', () => {
  const before = lockFixture();
  before[1].importers['.'].devDependencies.vite = { specifier: '^8.0.11', version: '8.4.1' };
  const after = structuredClone(before);
  after[1].importers['.'].devDependencies.vite = { specifier: '^8.4.2', version: '8.4.2' };
  verifyPackageManifest(
    { devDependencies: { vite: '^8.0.11' } },
    { devDependencies: { vite: '^8.4.2' } }
  );
  verifyWorkspace(
    { ...workspace, catalog: { vite: '^8.0.11' } },
    { ...workspace, catalog: { vite: '^8.4.2' } }
  );
  verifyLocks(before, after, 'security');
});

test('verify the actual checkout parents and candidate metadata before requesting the age check', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dependabot-policy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-C',
        directory,
        '-c',
        'user.name=Policy fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' }
    ).trim();
  git('init', '-q', '--object-format=sha1');

  const paths = [
    'pnpm-workspace.yaml',
    'pnpm-lock.yaml',
    'package.json',
    'packages/nxz/package.json',
  ];
  mkdirSync(join(directory, 'packages', 'nxz'), { recursive: true });
  const save = (config, documents, parents = [], nxz = manifest) => {
    writeFileSync(join(directory, paths[0]), JSON.stringify(config));
    writeFileSync(
      join(directory, paths[1]),
      documents.map((doc) => JSON.stringify(doc)).join('\n---\n')
    );
    writeFileSync(join(directory, paths[2]), JSON.stringify(manifest));
    writeFileSync(join(directory, paths[3]), JSON.stringify(nxz));
    git('add', '--', ...paths);
    return git(
      'commit-tree',
      git('write-tree'),
      '-m',
      'Policy fixture',
      ...parents.flatMap((parent) => ['-p', parent])
    );
  };
  const initial = lockFixture();
  initial[1].importers['packages/nxz'] = {
    devDependencies: { vitest: { specifier: '^5.1.2', version: '5.1.2' } },
  };
  const base = save(workspace, initial);
  const next = structuredClone(initial);
  next[1].snapshots['some-dev-package@1.0.1'] = {};
  next[1].importers['packages/nxz'].devDependencies.vitest = {
    specifier: '^5.1.3',
    version: '5.1.3',
  };
  const updatedNxz = { ...manifest, devDependencies: { vitest: '^5.1.3' } };
  const head = save(workspace, next, [base], updatedNxz);
  const testedMerge = git(
    'commit-tree',
    git('write-tree'),
    '-m',
    'Test merge',
    '-p',
    base,
    '-p',
    head
  );
  git('update-ref', 'HEAD', testedMerge);

  const workflow = new URL('../../scripts/dependabot-policy.mjs', import.meta.url);
  const receipt = new URL('../../scripts/check-dependabot-revision.sh', import.meta.url);
  const output = join(directory, 'action-output');
  const group = 'dependabot/npm_and_yarn/liblzma-security-abcdef1234';
  const checkParents = (sha) =>
    spawnSync('bash', [fileURLToPath(receipt)], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_SHA: testedMerge, BASE_SHA: base, HEAD_SHA: sha },
    });
  const runPolicy = (sha) =>
    spawnSync(process.execPath, [fileURLToPath(workflow), base, sha, group], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output },
    });

  const valid = checkParents(head);
  assert.equal(valid.status, 0, valid.stderr);
  const wrongParent = checkParents(base);
  assert.equal(wrongParent.status, 1, wrongParent.stderr);
  assert.match(wrongParent.stderr, /two parents/);
  const policy = runPolicy(testedMerge);
  assert.equal(policy.status, 0, policy.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'check_age=true\n');

  const changedWorkspace = save({ ...workspace, minimumReleaseAge: 1 }, next, [base]);
  const agePolicy = runPolicy(changedWorkspace);
  assert.equal(agePolicy.status, 1);
  assert.match(agePolicy.stderr, /Workspace configuration/);

  const changedCatalog = save(
    { ...workspace, catalog: { vitest: '~5.1.3' } },
    next,
    [base],
    updatedNxz
  );
  const catalogPolicy = runPolicy(changedCatalog);
  assert.equal(catalogPolicy.status, 1);
  assert.match(catalogPolicy.stderr, /range operator for vitest changed/);

  const modifiedManifest = save(workspace, next, [base], { ...updatedNxz, scripts: {} });
  const manifestPolicy = runPolicy(modifiedManifest);
  assert.equal(manifestPolicy.status, 1);
  assert.match(manifestPolicy.stderr, /Package metadata/);

  const modifiedLock = structuredClone(next);
  modifiedLock[1].packages['some-dev-package@1.0.1'] = {
    resolution: { integrity: 'test-integrity', tarball: 'https://example.invalid/package.tgz' },
  };
  const registryPolicy = runPolicy(save(workspace, modifiedLock, [base], updatedNxz));
  assert.equal(registryPolicy.status, 1);
  assert.match(registryPolicy.stderr, /Nonstandard package resolution/);

  const changedPreset = structuredClone(next);
  changedPreset[1].packages['@oorabona/release-it-preset@1.0.0'].resolution.integrity = 'different';
  const presetPolicy = runPolicy(save(workspace, changedPreset, [base]));
  assert.equal(presetPolicy.status, 1);
  assert.match(presetPolicy.stderr, /Release resolution for @oorabona\/release-it-preset changed/);
  assert.equal(readFileSync(output, 'utf8'), 'check_age=true\n');
});
