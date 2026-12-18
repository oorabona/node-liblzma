import assert from 'node:assert/strict';
import test from 'node:test';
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
  unchanged: {
    bytes: Buffer.from('lockfileVersion: base\n'),
    digest: '1522af7f86745d0cd1e4dfffec36a3225e94c23e919a3816d6e68f3c89733694',
  },
};
const files = [{ filename: file, status: 'modified' }];
const closedAt = '2026-12-18T12:15:00Z';
const signature = { isValid: true, wasSignedByGitHub: true };

function fixture() {
  const refs = new Map([['heads/master', base]]);
  const commits = new Map();
  const pulls = new Map();
  const events = new Map();
  const writes = [];
  const gitCalls = [];
  const log = [];
  let local = base;
  const state = {
    refs,
    commits,
    pulls,
    events,
    writes,
    gitCalls,
    log,
    faults: {},
    persist(candidate, parent = base) {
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
        git(args) {
          gitCalls.push(args);
          switch (args[0]) {
            case 'rev-parse':
              return local;
            case 'show':
              assert.deepEqual(args, ['show', `HEAD:${file}`]);
              return state.faults.committedBytes ?? candidate.bytes;
            case '-c':
              assert.ok(args.includes('commit'));
              local = pushed;
              break;
            case 'push':
              writes.push(['push', ...args.slice(1)]);
              if (state.faults.push) throw new Error('push failed');
              refs.set('heads/master', local);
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
    assert.equal(input.expectedHeadOid, base);
    const candidate = Object.values(candidates).find((c) => c.branch === input.branch.branchName);
    assert.ok(candidate);
    assert.equal(refs.get(`heads/${candidate.branch}`), base);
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
    if (state.faults.append === 'partial') result.errors = [{ message: 'response incomplete' }];
    return result;
  }

  function pullCollection(url, method, body) {
    if (method === 'POST') {
      writes.push(['open', body.head]);
      assert.equal(body.base, 'master');
      if (state.faults.open === 'failed') throw new Error('creation failed');
      const candidate = Object.values(candidates).find((entry) => entry.branch === body.head);
      assert.equal(refs.get(`heads/${body.head}`), candidate.sha);
      const number = Math.max(300, ...pulls.keys()) + 1;
      const pull = state.pull(number, candidate, { body: body.body });
      if (state.faults.open === 'lost') throw new Error('creation response lost');
      return pull;
    }
    const head = url.searchParams.get('head');
    return [...pulls.values()]
      .filter(
        (pull) =>
          pull.base.ref === 'master' &&
          (head ? head === `oorabona:${pull.head.ref}` : pull.state === 'open')
      )
      .map((pull) => (state.faults.omitBody === pull.number ? { ...pull, body: undefined } : pull));
  }

  function pullRequest(path, method, body) {
    const match = /^\/pulls\/(\d+)(\/files)?$/.exec(path);
    assert.ok(match, `Unexpected pull request route ${path}`);
    const number = Number(match[1]);
    const pull = pulls.get(number);
    if (match[2]) return pull.files ?? files;
    if (method === 'GET') return pull;
    writes.push([body.state, number]);
    if (state.faults.close === number) throw new Error('close failed');
    if (body.state === 'open' && state.faults.reopenReceipt) {
      return { ...pull, number: 999, state: 'open' };
    }
    pull.state = body.state;
    pull.closed_at = body.state === 'closed' ? closedAt : null;
    if (body.state === 'closed') {
      const history = events.get(number) ?? [];
      history.push({ id: 800, event: 'closed', actor: bot, created_at: closedAt });
      events.set(number, history);
      state.faults.afterClose?.(number);
    }
    return pull;
  }

  function api(route, { method = 'GET', body }) {
    if (route === '/graphql') return graphql(body);
    const url = new URL(route, 'https://api.github.com');
    assert.ok(url.pathname.startsWith(`/repos/${repository}/`));
    const path = url.pathname.slice(`/repos/${repository}`.length);
    const [, resource, id] = path.split('/');
    switch (resource) {
      case 'pulls':
        return id ? pullRequest(path, method, body) : pullCollection(url, method, body);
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
        return events.get(Number(id)) ?? [];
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
        size: commit.bytes.length,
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
  await state.run(b, 'typecheck');
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301], ['open', b.branch]]);
  assert.deepEqual(
    [...state.pulls.values()].filter((p) => p.state === 'closed').map((p) => p.number),
    [301]
  );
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
  const { a } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a, { state: 'closed', closed_at: closedAt });
  state.events.set(301, [{ id: 901, event: 'closed', actor: human, created_at: closedAt }]);
  state.refs.delete(`heads/${a.branch}`);
  await state.run(a);
  assert.deepEqual(state.writes, []);
  assert.equal(state.pulls.get(301).state, 'closed');
  assert.equal(state.refs.has(`heads/${a.branch}`), false);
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
});

test('an unexpected commit, stale master, or incomplete publication keeps the older PR', async () => {
  const { a, b } = candidates;
  const errors = {
    failed: /GraphQL request failed/,
    partial: /GraphQL request failed/,
    unsigned: /did not sign/,
    'wrong bytes': /did not verify/,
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
  const { a, b } = candidates;
  const state = fixture();
  state.persist(a);
  state.pull(301, a);
  state.faults.close = 301;
  await assert.rejects(state.run(b), /close failed/);
  assert.deepEqual(state.writes, [...prepared(b), ['closed', 301]]);
  assert.equal(state.pulls.get(301).state, 'open');
  state.faults.close = undefined;
  await state.run(b);
  assert.deepEqual(state.writes, [
    ...prepared(b),
    ['closed', 301],
    ['closed', 301],
    ['open', b.branch],
  ]);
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
