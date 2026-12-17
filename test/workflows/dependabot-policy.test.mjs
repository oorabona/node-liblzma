import assert from 'node:assert/strict';
import test from 'node:test';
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
  verifyPackageManifest(manifest, { ...manifest, devDependencies: { vitest: '^5.2.0' } }, 'vitest');
  verifyWorkspace(workspace, { ...workspace, catalog: { vitest: '^5.1.3' } }, 'security');
  const prerelease = { ...workspace, minimumReleaseAgeExclude: ['example@1.2.3-rc.1'] };
  verifyWorkspace(prerelease, prerelease, 'security');
});

test('reject major updates, downgrades and non-patch security updates', () => {
  assert.throws(
    () =>
      verifyPackageManifest(
        manifest,
        { ...manifest, devDependencies: { vitest: '^6.0.0' } },
        'vitest'
      ),
    /Unsupported version change for vitest/
  );
  assert.throws(
    () => verifyWorkspace(workspace, { ...workspace, catalog: { vitest: '^5.1.1' } }, 'vitest'),
    /downgraded/
  );
  assert.throws(
    () => verifyWorkspace(workspace, { ...workspace, catalog: { vitest: '^5.2.0' } }, 'security'),
    /Expected a security patch/
  );
});

test('reject changes to scripts and package managers', () => {
  for (const change of [{ scripts: {} }, { packageManager: 'pnpm@12.25.0' }]) {
    assert.throws(
      () => verifyPackageManifest(manifest, { ...manifest, ...change }, 'development'),
      /Package metadata/
    );
  }
});

test('reject a widened dependency range without a version upgrade', () => {
  assert.throws(
    () => verifyPackageManifest(
      { ...manifest, devDependencies: { vitest: '5.1.2' } }, manifest, 'vitest'
    ),
    /without an upgrade/
  );
});

test('reject changes to age exclusions, registries and wildcard exemptions', () => {
  for (const change of [
    { minimumReleaseAgeExclude: ['node-gyp@13.2.0', 'vitest@5.1.3'] },
    { minimumReleaseAge: 1 },
    { registry: 'https://example.com' },
  ]) {
    assert.throws(
      () => verifyWorkspace(workspace, { ...workspace, ...change }, 'security'),
      /Workspace configuration/
    );
  }
  const wildcard = { ...workspace, minimumReleaseAgeExclude: ['node-gyp'] };
  assert.throws(() => verifyWorkspace(wildcard, wildcard, 'security'), /an exact package version/);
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
  assert.throws(() => verifyLocks(before, after, 'security'), /Expected a security patch for vitest/);
});
