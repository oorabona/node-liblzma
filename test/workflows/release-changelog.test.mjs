import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const presetConfig = new URL(import.meta.resolve('@oorabona/release-it-preset/config/default'));
const presetDirectory = fileURLToPath(new URL('..', presetConfig));
const presetCli = fileURLToPath(new URL('../bin/cli.js', presetConfig));
const markdownDirectory = join(repository, 'node_modules', 'markdown-it');
const publishedHistory = '## [1.0.0] - 2026-01-01\n\n- Existing release history.';

function fixture(t, pkg = '.') {
  const root = mkdtempSync(join(tmpdir(), 'node-liblzma-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, pkg);
  const write = (filename, contents) => writeFileSync(join(cwd, filename), contents);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'node_modules', '@oorabona'), { recursive: true });
  symlinkSync(
    presetDirectory,
    join(root, 'node_modules', '@oorabona', 'release-it-preset'),
    'junction'
  );
  symlinkSync(markdownDirectory, join(root, 'node_modules', 'markdown-it'), 'junction');
  copyFileSync(
    join(repository, 'scripts', 'prepare-release-changelog.js'),
    join(root, 'scripts', 'prepare-release-changelog.js')
  );
  copyFileSync(join(repository, pkg, '.release-it.json'), join(cwd, '.release-it.json'));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\nnpm-cache/\n');
  writeFileSync(
    join(root, 'package.json'),
    '{"name":"release-fixture","version":"1.0.0","type":"module"}\n'
  );
  const name = pkg === '.' ? 'release-fixture' : pkg.split('/').at(-1);
  write('package.json', `${JSON.stringify({ name, version: '1.0.0', type: 'module' })}\n`);
  write('CHANGELOG.md', `# Changelog\n\n## [Unreleased]\n\n${publishedHistory}\n`);

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    PATH: `${join(repository, 'node_modules', '.bin')}${delimiter}${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'Release Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Release Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    GITHUB_REPOSITORY: 'example/release-fixture',
    npm_config_cache: join(root, 'npm-cache'),
    CHANGELOG_FILE: undefined,
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  let head;
  const commit = (message) => {
    git('add', '.');
    const tree = git('write-tree');
    head = git('commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message);
    git('update-ref', 'refs/heads/master', head);
    return head;
  };
  git('init', '--initial-branch=master');
  const base = commit(pkg === '.' ? 'Initial release' : `chore(${name}): release v0.9.0`);
  git('update-ref', 'refs/tags/v1.0.0', base);

  function release() {
    const oldRef = git('rev-parse', 'HEAD');
    const tags = git('tag', '--list');
    execFileSync(
      process.execPath,
      [
        presetCli,
        'default',
        '--ci',
        '--increment',
        'patch',
        '--no-git.commit',
        '--no-git.tag',
        '--no-git.push',
        '--no-github.release',
        '--no-npm.publish',
      ],
      {
        cwd,
        env: pkg === '.' ? env : { ...env, GIT_CHANGELOG_PATH: '.' },
        encoding: 'utf8',
        timeout: 30_000,
      }
    );
    assert.equal(git('rev-parse', 'HEAD'), oldRef);
    assert.equal(git('tag', '--list'), tags);
    return readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8');
  }

  return { write, commit, git, release, root };
}

test('a stable release combines manual and generated notes and preserves fenced history', (t) => {
  const { write, commit, git, release } = fixture(t);
  const duplicate = commit('fix: Keep an already listed fix').slice(0, 7);
  commit('fix: Add another generated fix');
  commit('feat: Add a generated feature');
  const example = '````md\n## [1.0.2] - 2000-01-01\n### Fixed\n---\n```\n````';
  const manual = [
    '### Fixed',
    '- A manual note with a nested bullet.',
    '  - A literal $& in a child note.',
    `- Keep an already listed fix ([${duplicate}](https://github.com/example/release-fixture/commit/${duplicate}))`,
    '',
    '---',
    '',
    example,
    '',
    '- A nested example.',
    '  - A version heading inside a list item.',
    '    ~~~md',
    '    ## [1.0.2] - 2000-02-01',
    '    ~~~',
    '',
    '~~~md',
    '    ~~~',
    '## [1.0.2] - 2000-03-01',
    '~~~',
  ].join('\n');
  write('CHANGELOG.md', `# Changelog\n\n## [Unreleased]\n\n${manual}\n\n${publishedHistory}\n`);
  commit('Write manual release notes');

  const first = release();
  assert.match(first, /## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}\n\n### Fixed/);
  assert.ok(first.includes(manual));
  assert.ok(first.includes('- Add another generated fix'));
  assert.match(first, /### Added\n- Add a generated feature/);
  assert.equal(first.split('Keep an already listed fix').length - 1, 1, first);
  assert.ok(first.includes(publishedHistory));
  assert.doesNotMatch(first, /^## \[1\.0\.2\] - 2000-02-01$/m);
  const firstHeading = first.match(/^## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}$/m)[0];
  const firstEntry = first.slice(first.indexOf(firstHeading), first.indexOf(publishedHistory));

  const published = commit('Release fixture v1.0.1');
  git('update-ref', 'refs/tags/v1.0.1', published);
  commit('fix: Document the next release');
  const second = release();
  assert.match(
    second,
    /^# Changelog\n\n## \[Unreleased\]\n\n## \[1\.0\.2\] - \d{4}-\d{2}-\d{2}\n\n### Fixed\n- Document the next release/
  );
  assert.equal(
    second.slice(second.indexOf(firstHeading), second.indexOf(publishedHistory)),
    firstEntry
  );
  assert.ok(second.includes(publishedHistory));
});

test('a stable release moves manual-only notes without the empty generator placeholder', (t) => {
  const { write, commit, release } = fixture(t);
  write(
    'CHANGELOG.md',
    `# Changelog\n\n## [Unreleased]\n\n### Security\n- A manual note.\n\n${publishedHistory}\n`
  );
  commit('Write a manual note');
  const output = release();
  assert.match(output, /## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}\n\n### Security\n- A manual note\./);
  assert.ok(!output.includes('No changes yet.'));
});

test('a stable release keeps the preset fallback when there are no notes at all', (t) => {
  const output = fixture(t).release();
  assert.match(output, /## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}\n\nNo changes yet\./);
});

test('a stable release generates the section when Unreleased is missing', (t) => {
  const { write, commit, release } = fixture(t);
  write('CHANGELOG.md', `# Changelog\n\n${publishedHistory}\n`);
  commit('fix: Record the change without a manual section');
  const output = release();
  assert.match(output, /## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}\n\n### Fixed\n- Record the change/);
  assert.ok(output.includes(publishedHistory));
});

for (const name of ['tar-xz', 'nxz']) {
  test(`the ${name} release generates its own notes from the workspace baseline`, (t) => {
    const { write, commit, git, release, root } = fixture(t, `packages/${name}`);
    write('fixture.txt', 'A change in the previous workspace release');
    commit('fix: A fix already released by this workspace');
    commit(`chore(${name}): release v1.0.0`);
    write('fixture.txt', 'A workspace change');
    commit('fix: A workspace-only change');
    writeFileSync(join(root, 'unrelated.txt'), 'A root change');
    const rootChange = commit('feat: An unrelated root change');
    git('update-ref', 'refs/tags/v2.0.0', rootChange);
    write(
      'CHANGELOG.md',
      `# Changelog\n\n## [Unreleased]\n\n### Security\n- A manual workspace note.\n\n${publishedHistory}\n`
    );
    commit('Write workspace release notes');
    const output = release();
    assert.match(
      output,
      /## \[1\.0\.1\] - \d{4}-\d{2}-\d{2}\n\n### Security\n- A manual workspace note\./
    );
    assert.match(output, /### Fixed\n- A workspace-only change/);
    assert.ok(!output.includes('An unrelated root change'));
    assert.ok(!output.includes('A fix already released by this workspace'));
    assert.ok(output.includes(publishedHistory));
  });
}
