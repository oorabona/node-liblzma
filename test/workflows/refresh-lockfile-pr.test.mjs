import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runRefresh } from '../../scripts/refresh-lockfile-pr.mjs';

const repository = 'oorabona/node-liblzma';
const base = 'a'.repeat(40);
const pushed = 'b'.repeat(40);
const file = 'pnpm-lock.yaml';
const bot = { id: 41898282, login: 'github-actions[bot]' };
const human = { id: 1456858, login: 'oorabona' };
const attribution = 'This PR was created automatically by the refresh-lockfile workflow.';
const candidates = {
  a: {
    bytes: Buffer.from('lockfileVersion: A\n'),
    digest: '0708289137e0fae244f63c8e747bf58872cc051c7f96cd00486562148c6f4742',
    branch:
      'chore/refresh-lockfile-c94113c830bea23b4e5d233121cd19834cd664792aeb9a448e941202c27ed45e',
    sha: '1'.repeat(40),
    blob: 'e'.repeat(40),
  },
  b: {
    bytes: Buffer.from('lockfileVersion: B\n'),
    digest: '72a40acd9d377367c95f70dc7581778e45eea9a83d5ceb0958dfe726bc2e1f2a',
    branch:
      'chore/refresh-lockfile-14cd1e6fad6ba4f57de676df406a586d8ef12e865f214480b31a568e710a65df',
    sha: '2'.repeat(40),
    blob: 'f'.repeat(40),
  },
  c: {
    bytes: Buffer.from('lockfileVersion: C\n'),
    digest: 'f1d1836bc57a4ccd9d883e807df192f21f8406ed120a30814dfd32ad4ebfbe45',
    branch:
      'chore/refresh-lockfile-1befda3a24ad3046051beca12f36aafac46d3191ec076bd918585564b5d487a7',
    sha: '3'.repeat(40),
    blob: '9'.repeat(40),
  },
  d: {
    bytes: Buffer.from('lockfileVersion: D\n'),
    digest: '3aa7679c97fb53a25e8151a0fed17eed5fb8d4bbb0a6504f114eb5db7e4fa887',
    branch:
      'chore/refresh-lockfile-a7418142282a2854f806192504f93b1b94ceb53276b09f0ca859166d47cc0d1a',
    sha: '4'.repeat(40),
    blob: '8'.repeat(40),
  },
  unchanged: {
    bytes: Buffer.from('lockfileVersion: base\n'),
    digest: '1522af7f86745d0cd1e4dfffec36a3225e94c23e919a3816d6e68f3c89733694',
  },
};
candidates.afterPush = {
  ...candidates.a,
  branch: 'chore/refresh-lockfile-23e0eacb8897c6d6eadac723dede3ad2aa16bb1ffd4f14920d9c9b3562dd7b5b',
  sha: '5'.repeat(40),
};
const files = [{ filename: file, status: 'modified' }];
const closedAt = '2026-12-18T12:15:00Z';
const signature = { isValid: true, wasSignedByGitHub: true };

function fixture(initial = base) {
  const refs = new Map([['heads/master', initial]]);
  const commits = new Map();
  const pulls = new Map();
  const events = new Map();
  const writes = [];
  const gitCalls = [];
  const log = [];
  let local = initial;
  const state = {
    refs,
    commits,
    pulls,
    events,
    writes,
    gitCalls,
    log,
    faults: {},
    persist(candidate, parent = initial) {
      refs.set(`heads/${candidate.branch}`, candidate.sha);
      commits.set(candidate.sha, {
        sha: candidate.sha,
        parent,
        bytes: candidate.bytes,
        signature,
        files: [{ ...files[0], sha: candidate.blob }],
        author: bot,
      });
    },
    pull(number, candidate, overrides = {}) {
      const pull = {
        number,
        body: `Automated refresh.\n\n${attribution}`,
        state: 'open',
        user: bot,
        base: { ref: 'master', repo: { full_name: repository } },
        head: { ref: candidate.branch, sha: candidate.sha, repo: { full_name: repository } },
        commits: 1,
        changed_files: 1,
        closed_at: null,
        merged_at: null,
        ...overrides,
      };
      pulls.set(number, pull);
      return pull;
    },
    async run(candidate = candidates.a, failed = 'lint', overrides = {}) {
      let written;
      let staged;
      let committed;
      const env = {
        GITHUB_REPOSITORY: repository,
        GITHUB_REF: 'refs/heads/master',
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_SHA: local,
        CHECKED_BASE: local,
        CHANGED: String(Boolean(candidate.branch)),
        FAILED_CHECK: failed,
        LOCKFILE_DIGEST: candidate.digest,
        LOCKFILE_ARTIFACT: '/runner-temp/lockfile-refresh/pnpm-lock.yaml',
        ...overrides,
      };
      await runRefresh(env, {
        api: async (route, options = {}) => structuredClone(api(route, options)),
        git(args, options = {}) {
          gitCalls.push(args);
          switch (args[0]) {
            case 'rev-parse':
              return local;
            case 'show': {
              assert.deepEqual(args, ['show', `HEAD:${file}`]);
              const bytes = state.faults.committedBytes ?? committed;
              assert.ok(options.maxBuffer >= bytes.length);
              return options.raw ? bytes : bytes.toString('utf8');
            }
            case 'add':
              assert.deepEqual(args, ['add', '--', file]);
              staged = written;
              break;
            case '-c':
              assert.ok(args.includes('commit'));
              assert.ok(staged, 'lockfile staged from the artifact');
              committed = staged;
              local = pushed;
              break;
            case 'push':
              writes.push(['push', ...args.slice(1)]);
              if (state.faults.push) throw new Error('push failed');
              refs.set('heads/master', state.faults.remoteAfterPush ?? local);
              break;
          }
        },
        read(path) {
          assert.equal(path, candidate.branch ? env.LOCKFILE_ARTIFACT : file);
          return candidate.bytes;
        },
        write(path, bytes) {
          assert.equal(path, file);
          assert.deepEqual(bytes, candidate.bytes);
          written = bytes;
        },
        log: (message) => log.push(message),
      });
    },
  };

  function graphql(body) {
    if (body.query.includes('VerifyLockfile')) {
      const commit = commits.get(body.variables.oid);
      if (state.faults.missingSignature === commit.sha) {
        return { data: { repository: { object: null } } };
      }
      return { data: { repository: { object: { oid: commit.sha, signature: commit.signature } } } };
    }
    const input = body.variables.input;
    assert.equal(input.branch.repositoryNameWithOwner, repository);
    assert.equal(input.expectedHeadOid, initial);
    const candidate = Object.values(candidates).find((c) => c.branch === input.branch.branchName);
    assert.ok(candidate);
    assert.equal(refs.get(`heads/${candidate.branch}`), initial);
    assert.deepEqual(input.fileChanges, {
      additions: [{ path: file, contents: candidate.bytes.toString('base64') }],
    });
    writes.push(['commit', candidate.branch]);
    if (state.faults.append === 'failed') return { errors: [{ message: 'append failed' }] };
    state.persist(candidate);
    const commit = commits.get(candidate.sha);
    switch (state.faults.append) {
      case 'unsigned':
        commit.signature = { ...signature, wasSignedByGitHub: false };
        break;
      case 'wrong bytes':
        commit.bytes = candidates.a.bytes;
        break;
      case 'wrong parent':
        commit.parent = pushed;
        break;
      case 'stale':
        refs.set('heads/master', pushed);
        break;
      case 'moved branch':
        refs.set(`heads/${candidate.branch}`, pushed);
        break;
    }
    const result = {
      data: { createCommitOnBranch: { commit: { oid: commit.sha, signature: commit.signature } } },
    };
    if (state.faults.append === 'signature mismatch') {
      commit.signature = { ...signature, isValid: false };
    }
    if (state.faults.append === 'partial') result.errors = [{ message: 'response incomplete' }];
    return result;
  }

  function createPull(body) {
    writes.push(['open', body.head]);
    assert.equal(body.base, 'master');
    if (state.faults.open === 'failed') throw new Error('creation failed');
    const candidate = Object.values(candidates).find((entry) => entry.branch === body.head);
    assert.equal(refs.get(`heads/${body.head}`), candidate.sha);
    const number = Math.max(300, ...pulls.keys()) + 1;
    const pull = state.pull(number, candidate, { body: body.body });
    if (state.faults.open === 'lost') throw new Error('creation response lost');
    if (state.faults.open === 'wrong receipt') {
      return { ...pull, head: { ...pull.head, ref: candidates.a.branch } };
    }
    if (state.faults.open === 'wrong SHA') {
      return { ...pull, head: { ...pull.head, sha: pushed } };
    }
    return pull;
  }

  function pullCollection(url, { method, body, paginate }) {
    if (method === 'POST') return createPull(body);
    const head = url.searchParams.get('head');
    const wanted = url.searchParams.get('state') ?? 'open';
    if (head && state.faults.hiddenHistory) return [];
    const inventory = [...pulls.values()]
      .filter(
        (pull) =>
          pull.base.ref === 'master' &&
          (wanted === 'all' || wanted === pull.state) &&
          (!head || head === `oorabona:${pull.head.ref}`)
      )
      .map(({ number, ...pull }) => ({
        ...pull,
        number,
        body: state.faults.omitBody === number ? undefined : pull.body,
        head: state.faults.omitHead === number ? undefined : pull.head,
      }));
    const transform = head ? state.faults.history : state.faults.openInventory;
    const result = transform ? inventory.map(transform) : inventory;
    return paginate ? result : result.slice(0, 1);
  }

  function pullRequest(path, method, body) {
    const match = /^\/pulls\/(\d+)(\/files)?$/.exec(path);
    assert.ok(match, `Unexpected pull request route ${path}`);
    const number = Number(match[1]);
    const pull = pulls.get(number);
    if (match[2]) return pull.files ?? files;
    if (method === 'GET') {
      if (state.faults.missingDetails === number) return { ...pull, head: undefined };
      return state.faults.details?.(pull) ?? pull;
    }
    return updatePull(pull, body.state);
  }

  function updatePull(pull, next) {
    const { number } = pull;
    writes.push([next, number]);
    if (state.faults.close === number) throw new Error('close failed');
    if (next === 'open' && state.faults.reopenReceipt) {
      return { ...pull, number: 999, state: 'open' };
    }
    pull.state = next;
    pull.closed_at = next === 'closed' ? closedAt : null;
    if (next === 'closed') {
      const history = events.get(number) ?? [];
      history.push({ id: 800, event: 'closed', actor: bot, created_at: closedAt });
      events.set(number, history);
      state.faults.afterClose?.(number);
    }
    return state.faults.badClosureReceipt === number ? { ...pull, number: 999 } : pull;
  }

  function api(route, { method = 'GET', body, paginate }) {
    if (route === '/graphql') return graphql(body);
    const url = new URL(route, 'https://api.github.com');
    assert.ok(url.pathname.startsWith(`/repos/${repository}/`));
    const path = url.pathname.slice(`/repos/${repository}`.length);
    const [, resource, id] = path.split('/');
    switch (resource) {
      case 'pulls':
        return id
          ? pullRequest(path, method, body)
          : pullCollection(url, { method, body, paginate });
      case 'git':
        return gitData(path, id, method, body);
      case 'commits': {
        const commit = commits.get(id);
        assert.ok(commit);
        return {
          sha: commit.sha,
          author: commit.author,
          parents: [{ sha: commit.parent }],
          files: commit.files,
        };
      }
      case 'issues':
        assert.ok(path.endsWith('/timeline'));
        return paginate
          ? (events.get(Number(id)) ?? [])
          : (events.get(Number(id))?.slice(0, 1) ?? []);
      default:
        assert.fail(`Unexpected ${method} ${route}`);
    }
  }

  function gitData(path, id, method, body) {
    if (id === 'blobs') {
      const sha = path.split('/').at(-1);
      const commit = [...commits.values()].find((entry) => entry.files[0].sha === sha);
      assert.ok(commit);
      return {
        sha,
        size: state.faults.badBlobLength === sha ? 0 : commit.bytes.length,
        encoding: 'base64',
        content: commit.bytes.toString('base64'),
      };
    }
    if (id === 'refs') {
      assert.equal(method, 'POST');
      writes.push(['ref', body.ref, body.sha]);
      assert.equal(refs.has(body.ref.slice(5)), false);
      refs.set(body.ref.slice(5), body.sha);
      return {};
    }
    assert.equal(id, 'ref');
    const ref = path.slice('/git/ref/'.length);
    const sha = refs.get(ref);
    if (!sha) throw Object.assign(new Error('ref not found'), { status: 404 });
    return { ref: `refs/${ref}`, object: { sha } };
  }
  return state;
}

const prepared = (candidate) => [
  ['ref', `refs/heads/${candidate.branch}`, base],
  ['commit', candidate.branch],
];

test('a failed refresh, identical repeat, and clean refresh use one PR and retain its branch', async () => {
  const { a, unchanged } = candidates;
  const state = fixture();
  await state.run();
  state.pulls.get(301).body += '\r\n\r\nMaintainer note with the review status.';
  await state.run();
  assert.deepEqual(state.writes, [...prepared(a), ['open', a.branch]]);
  assert.equal(state.pulls.get(301).state, 'open');
  await state.run(unchanged, '');
  assert.deepEqual(state.writes, [...prepared(a), ['open', a.branch], ['closed', 301]]);
  assert.equal(state.refs.get(`heads/${a.branch}`), a.sha);
});

test('a new signed proposal replaces only attributable lockfile PRs', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a);
  state.pull(
    240,
    { ...a, branch: 'dependabot/npm_and_yarn/typescript-7.0.2' },
    {
      user: { id: 49699333, login: 'dependabot[bot]' },
    }
  );
  state.pull(401, a, { user: human });
  state.pull(402, a, {
    head: { ...state.pulls.get(301).head, repo: { full_name: 'fork/node-liblzma' } },
  });
  state.pull(403, a, { body: 'Another workflow' });
  state.pull(404, { ...a, branch: 'chore/refresh-lockfile-20261216' });
  state.pull(405, a, { commits: 2 });
  state.pull(406, a, { files: [{ filename: 'package.json', status: 'modified' }] });
  state.pull(407, { ...a, sha: '7'.repeat(40) });
  state.commits.set('7'.repeat(40), {
    ...state.commits.get(a.sha),
    sha: '7'.repeat(40),
    author: human,
  });
  state.pull(408, a, { user: { id: 58, login: 'another[bot]' } });
  state.pull(409, a, { base: { ref: 'master', repo: { full_name: 'fork/node-liblzma' } } });
  state.pull(410, a, {
    files: [{ filename: file, status: 'renamed', previous_filename: 'config.yml' }],
  });
  state.pull(411, { ...a, branch: candidates.c.branch });
  state.persist(candidates.d);
  state.commits.get(candidates.d.sha).signature = { ...signature, wasSignedByGitHub: false };
  state.pull(412, candidates.d);
  state.pull(413, a, { body: `An unrelated workflow copied "${attribution}" in its summary.` });
  const mixedCommit = { ...a, sha: '6'.repeat(40) };
  state.commits.set(mixedCommit.sha, {
    ...state.commits.get(a.sha),
    sha: mixedCommit.sha,
    files: [
      { ...files[0], sha: a.blob },
      { filename: 'package.json', status: 'modified' },
    ],
  });
  state.pull(414, mixedCommit);
  await state.run(b, 'typecheck');
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301], ['open', b.branch]]);
  assert.deepEqual(
    [...state.pulls.values()].filter((p) => p.state === 'closed').map((p) => p.number),
    [301]
  );
});

test('identical bytes checked against a new master use a new candidate ref', async () => {
  const { a, afterPush } = candidates;
  const state = fixture(pushed);
  state.persist(a, base);
  state.pull(301, a);
  await state.run(afterPush, 'build');
  assert.deepEqual(state.writes, [
    ['ref', `refs/heads/${afterPush.branch}`, pushed],
    ['commit', afterPush.branch],
    ['closed', 301],
    ['open', afterPush.branch],
  ]);
});

test('an already open candidate survives while an obsolete sibling is closed', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a);
  state.pull(302, b);
  await state.run(b);
  assert.deepEqual(state.writes, [['closed', 301]]);
  assert.equal(state.pulls.get(302).state, 'open');
});

test('a current proposal is reused only while its head and both inventories agree', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a);
  state.pull(302, b);
  state.faults.openInventory = (pull) =>
    pull.number === 302 ? { ...pull, head: { ...pull.head, sha: pushed } } : pull;
  await assert.rejects(state.run(b), /changed|conflicting/);
  state.faults.openInventory = undefined;
  state.commits.set(pushed, { ...state.commits.get(b.sha), sha: pushed });
  state.refs.set(`heads/${b.branch}`, pushed);
  await assert.rejects(state.run(b), /did not verify/);
  assert.deepEqual(state.writes, []);
  state.refs.set(`heads/${b.branch}`, b.sha);
  state.faults.omitBody = 302;
  await state.run(b);
  assert.deepEqual(state.writes, [['closed', 301]]);
});

test('conflicting authorship or attribution across GitHub views stops all writes', async () => {
  const { a, b } = candidates;
  for (const view of ['history', 'openInventory']) {
    const state = fixture();
    state.persist(a);
    state.persist(b);
    state.pull(301, a);
    state.pull(302, b);
    for (const changed of [{ user: human }, { body: 'Attribution explicitly removed.' }]) {
      state.faults[view] = (pull) => (pull.number === 302 ? { ...pull, ...changed } : pull);
      await assert.rejects(state.run(b), /Pull request #302 changed/);
    }
    assert.deepEqual(state.writes, []);
  }
});

test('a protected PR on the candidate branch stops retirement', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a);
  state.pull(302, b, { user: human });
  await assert.rejects(state.run(b), /protected pull request/);
  assert.deepEqual(state.writes, []);
});

test('manual closure is respected, including when its branch was deleted', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a, { state: 'closed', closed_at: closedAt });
  state.events.set(301, [{ id: 901, event: 'closed', actor: human, created_at: closedAt }]);
  state.refs.delete(`heads/${a.branch}`);
  state.persist(b);
  state.pull(302, b);
  await state.run(a);
  assert.deepEqual(state.writes, [['closed', 302]]);
  assert.equal(state.pulls.get(301).state, 'closed');
  assert.equal(state.refs.has(`heads/${a.branch}`), false);
});

test('a stale closure summary cannot reopen a more recently closed proposal', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a, { state: 'closed', closed_at: closedAt });
  state.pull(302, b);
  state.events.set(301, [{ id: 901, event: 'closed', actor: bot, created_at: closedAt }]);
  state.faults.details = (pull) =>
    pull.number === 301 ? { ...pull, closed_at: '2026-12-18T12:16:00Z' } : pull;
  await assert.rejects(state.run(a), /changed|contradict|closure/i);
  state.faults.details = (pull) => (pull.number === 301 ? { ...pull, merged_at: closedAt } : pull);
  await assert.rejects(state.run(a), /changed|contradict|closure/i);
  assert.deepEqual(state.writes, []);
});

test('reopening requires the current closure event even when its branch is ready', async () => {
  const { a } = candidates;
  const stale = '2026-12-18T12:14:00Z';
  const olderBot = { id: 900, event: 'closed', actor: bot, created_at: stale };
  const lastHuman = { id: 901, event: 'closed', actor: human, created_at: closedAt };
  const currentBot = { ...olderBot, created_at: closedAt };
  for (const history of [
    [],
    [olderBot],
    [currentBot, lastHuman],
    [currentBot, {}],
    [currentBot, { ...lastHuman, event: 'reopened' }],
  ]) {
    const state = fixture();
    state.persist(a);
    state.pull(301, a, { state: 'closed', closed_at: closedAt });
    state.events.set(301, history);
    await state.run(a);
    assert.deepEqual(state.writes, []);
  }
  const merged = fixture();
  merged.persist(a);
  merged.pull(301, a, { state: 'closed', closed_at: closedAt, merged_at: closedAt });
  merged.events.set(301, [currentBot]);
  await merged.run(a);
  assert.deepEqual(merged.writes, []);
});

test('only the current recorded bot closure permits reopening', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a, { state: 'closed', closed_at: closedAt });
  state.pull(302, b);
  state.events.set(301, [{ id: 900, event: 'closed', actor: bot, created_at: closedAt }]);
  state.faults.afterClose = () => {
    state.events.get(301).push({ id: 901, event: 'closed', actor: human, created_at: closedAt });
  };
  await assert.rejects(state.run(a), /Publication state changed/);
  assert.deepEqual(state.writes, [['closed', 302]]);
  state.events.get(301).pop();
  state.faults.reopenReceipt = true;
  await assert.rejects(state.run(a), /did not confirm publication/);
  assert.equal(state.pulls.get(301).state, 'closed');
  state.faults.reopenReceipt = false;
  await state.run(a);
  assert.deepEqual(state.writes, [
    ['closed', 302],
    ['open', 301],
    ['open', 301],
  ]);
});

test('retirement after a checked update requires the successful push', async () => {
  const { a, b } = candidates;
  for (const fails of [false, true]) {
    const state = fixture();
    state.persist(a);
    state.pull(301, a);
    state.faults.push = fails;
    const push = ['push', 'origin', 'HEAD:refs/heads/master'];
    if (fails) {
      await assert.rejects(state.run(b, 'none'), /push failed/);
      assert.deepEqual(state.writes, [push]);
    } else {
      await state.run(b, 'none');
      assert.deepEqual(state.writes, [push, ['closed', 301]]);
    }
  }
  const state = fixture();
  state.persist(a);
  state.pull(301, a);
  state.faults.committedBytes = a.bytes;
  await assert.rejects(state.run(b, 'none'), /does not contain the checked lockfile bytes/);
  assert.deepEqual(state.writes, []);
  const moved = fixture();
  moved.persist(a);
  moved.pull(301, a);
  moved.faults.remoteAfterPush = 'c'.repeat(40);
  await assert.rejects(moved.run(b, 'none'), /Master advanced/);
  assert.deepEqual(moved.writes, [['push', 'origin', 'HEAD:refs/heads/master']]);
});

test('an unexpected commit, stale master, or incomplete publication keeps the older PR', async () => {
  const { a, b } = candidates;
  const errors = {
    failed: /GraphQL request failed/,
    partial: /GraphQL request failed/,
    unsigned: /did not sign/,
    'wrong bytes': /did not verify/,
    'wrong parent': /did not verify/,
    'signature mismatch': /did not verify/,
    stale: /Master advanced/,
    'moved branch': /Publication state changed/,
  };
  for (const [failure, error] of Object.entries(errors)) {
    const state = fixture();
    state.persist(a);
    state.pull(301, a);
    state.faults.append = failure;
    await assert.rejects(state.run(b), error);
    assert.deepEqual(state.writes, prepared(b), failure);
    assert.equal(state.pulls.get(301).state, 'open', failure);
  }
});

test('prepared refs, list summaries and publication receipts must agree', async () => {
  const { a, b } = candidates;
  const existing = fixture();
  existing.persist(a);
  existing.pull(301, a);
  existing.persist(b, pushed);
  await assert.rejects(existing.run(b), /did not verify/);
  assert.deepEqual(existing.writes, []);

  const ambiguous = fixture();
  ambiguous.persist(a);
  ambiguous.pull(301, a);
  ambiguous.faults.hiddenHistory = true;
  await assert.rejects(ambiguous.run(a), /conflicting inventories/);
  assert.deepEqual(ambiguous.writes, []);

  for (const fault of ['wrong receipt', 'wrong SHA']) {
    const receipt = fixture();
    receipt.faults.open = fault;
    await assert.rejects(receipt.run(b), /did not confirm publication/);
    assert.deepEqual(receipt.writes, [...prepared(b), ['open', b.branch]]);
  }
});

test('a head that changes after preflight halts remaining closures', async () => {
  const { a, b, unchanged } = candidates;
  const state = fixture();
  state.persist(a);
  state.persist(b);
  state.pull(301, a);
  state.pull(302, b);
  state.faults.afterClose = () => {
    state.refs.set(`heads/${b.branch}`, pushed);
  };
  await assert.rejects(state.run(unchanged, ''), /lost workflow ownership/);
  assert.deepEqual(state.writes, [['closed', 301]]);
  assert.equal(state.pulls.get(302).state, 'open');
  state.pulls.get(302).head.sha = pushed;
  state.pulls.get(302).commits = 2;
  await state.run(unchanged, '');
  assert.deepEqual(state.writes, [['closed', 301]]);
});

test('master, PR target and candidate are checked again after a preceding closure', async () => {
  const { a, b, c, unchanged } = candidates;
  for (const change of ['master', 'pull target', 'replacement']) {
    const state = fixture();
    state.persist(a);
    state.persist(b);
    state.pull(301, a);
    state.pull(302, b);
    let remainingReads = 0;
    state.faults.afterClose = () => {
      if (change === 'master') state.refs.set('heads/master', pushed);
      if (change === 'replacement') state.refs.set(`heads/${c.branch}`, pushed);
    };
    state.faults.details = (pull) => {
      if (change !== 'pull target' || pull.number !== 302 || ++remainingReads !== 3) return pull;
      return { ...pull, base: { ...pull.base, ref: 'maintenance' } };
    };
    if (change === 'replacement') {
      await assert.rejects(state.run(c), /Publication state changed/);
      assert.deepEqual(state.writes, [...prepared(c), ['closed', 301]]);
    } else {
      await assert.rejects(state.run(unchanged, ''), /Master advanced|Pull request #302 changed/);
      assert.deepEqual(state.writes, [['closed', 301]]);
    }
    assert.equal(state.pulls.get(302).state, 'open');
  }
});

test('a summary without attribution is hydrated, but missing signed commit data stops writes', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a);
  state.faults.omitBody = 301;
  state.faults.missingSignature = a.sha;
  await assert.rejects(state.run(b), /did not return signature information/);
  assert.deepEqual(state.writes, []);
  state.faults.missingSignature = undefined;
  await state.run(b);
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301], ['open', b.branch]]);
});

test('a failed retirement stops publication and leaves the verified ref to retry', async () => {
  const { a, b, c, d } = candidates;
  const state = fixture();
  for (const [offset, candidate] of [a, b, c].entries()) {
    state.persist(candidate);
    state.pull(301 + offset, candidate);
  }
  state.faults.close = 302;
  await assert.rejects(state.run(d), /close failed/);
  assert.deepEqual(state.writes, [...prepared(d), ['closed', 301], ['closed', 302]]);
  assert.equal(state.pulls.get(301).state, 'closed');
  assert.equal(state.pulls.get(302).state, 'open');
  assert.equal(state.pulls.get(303).state, 'open');
  state.faults.close = undefined;
  state.faults.badClosureReceipt = 302;
  await assert.rejects(state.run(d), /Pull request #302 changed/);
  assert.equal(state.pulls.get(303).state, 'open');
  state.faults.badClosureReceipt = undefined;
  await state.run(d);
  assert.deepEqual(state.writes, [
    ...prepared(d),
    ['closed', 301],
    ['closed', 302],
    ['closed', 302],
    ['closed', 303],
    ['open', d.branch],
  ]);
});

test('partial inventories, file comparisons and blobs cannot authorize a duplicate', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  const old = state.pull(301, a);
  state.faults.omitHead = 301;
  state.faults.missingDetails = 301;
  await assert.rejects(state.run(b), /incomplete inventory entry/);
  state.faults.missingDetails = undefined;
  old.files = [...files, { filename: 'package.json', status: 'modified' }];
  await assert.rejects(state.run(b), /did not return the file comparison/);
  old.files = files;
  state.faults.badBlobLength = a.blob;
  await assert.rejects(state.run(b), /incomplete lockfile blob/);
  assert.deepEqual(state.writes, []);
  state.faults.badBlobLength = undefined;
  await state.run(b);
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301], ['open', b.branch]]);
});

test('an incomplete ownership detail is distinct from an explicitly unrelated proposal', async () => {
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a);
  state.faults.openInventory = (pull) => ({
    ...pull,
    head: { ...pull.head, sha: pushed, repo: undefined },
  });
  await assert.rejects(state.run(b), /Pull request #301 changed/);
  state.faults.openInventory = (pull) => ({ ...pull, head: { ...pull.head, repo: undefined } });
  for (const key of ['user', 'body']) {
    state.faults.details = (pull) => ({ ...pull, [key]: undefined });
    await assert.rejects(state.run(b), /Pull request #301 changed/);
  }
  state.faults.details = undefined;
  state.commits.get(a.sha).files[0].status = undefined;
  await assert.rejects(state.run(b), /incomplete|did not return|did not confirm/i);
  state.commits.get(a.sha).files[0].status = 'modified';
  state.commits.get(a.sha).signature = { wasSignedByGitHub: true };
  await assert.rejects(state.run(b), /incomplete|did not return|did not confirm/i);
  assert.deepEqual(state.writes, []);
  state.commits.get(a.sha).signature = signature;
  await state.run(b);
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301], ['open', b.branch]]);
});

test('the Node CLI executes and refuses an unverified master revision', () => {
  const script = new URL('../../scripts/refresh-lockfile-pr.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(script)], {
    encoding: 'utf8',
    env: {
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/master',
      GITHUB_SHA: base,
      CHECKED_BASE: pushed,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checkout does not match the checked master revision/);
});

test('retry recovers an interrupted commit or PR publication without new refs', async () => {
  const { a } = candidates;
  for (const fault of ['failed', 'lost']) {
    const state = fixture();
    state.refs.set(`heads/${a.branch}`, base);
    state.faults.open = fault;
    await assert.rejects(state.run(a), /creation/);
    state.faults.open = undefined;
    await state.run(a);
    assert.deepEqual(state.writes, [
      ['commit', a.branch],
      ['open', a.branch],
      ...(fault === 'failed' ? [['open', a.branch]] : []),
    ]);
    assert.equal(state.pulls.size, 1);
    assert.equal(state.pulls.get(301).state, 'open');
  }
});

test('foreign ref, forced check, partial check result and bad artifact cannot write', async () => {
  const { a } = candidates;
  const state = fixture();
  await state.run(a, 'lint', { GITHUB_REF: 'refs/heads/another-branch' });
  await state.run(a, 'lint', { GITHUB_EVENT_NAME: 'workflow_dispatch', FORCE_CHANGE: 'true' });
  await assert.rejects(state.run(a, ''), /complete check result/);
  await assert.rejects(state.run(a, 'lint', { CHECKED_BASE: pushed }), /checked master revision/);
  await assert.rejects(state.run(a, 'lint', { LOCKFILE_DIGEST: 'wrong' }), /generation job digest/);
  assert.deepEqual(state.writes, []);
});
