import assert from 'node:assert/strict';
import test from 'node:test';
import { githubApi, reconcile } from '../../scripts/dependabot-merge.mjs';

const repository = 'oorabona/node-liblzma';
const base = '1'.repeat(40);
const head = '2'.repeat(40);
const merge = '3'.repeat(40);
const ref = 'dependabot/npm_and_yarn/liblzma-development-abcdef1234';
const signoff = 'Signed-off-by: dependabot[bot] <support@github.com>';
const receipt = `Verify Dependabot revision 301 ${base} ${head}`;
const success = (name) => ({ name, conclusion: 'success' });
const analyses = ['actions', 'c-cpp', 'javascript-typescript', 'python'].map(
  (l) => `Analyze (${l})`
);

function fixture() {
  const pull = {
    number: 301,
    state: 'open',
    draft: false,
    user: { id: 49699333, login: 'dependabot[bot]' },
    base: { sha: base, ref: 'master', repo: { full_name: repository } },
    head: { sha: head, ref, repo: { full_name: repository } },
    changed_files: 1,
  };
  const rules = [
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'Dependency Policy', integration_id: 15368 }],
      },
    },
    { type: 'required_signatures' },
    {
      type: 'pull_request',
      parameters: {
        require_last_push_approval: true,
        require_extra_approval_for_unattributed_changes: true,
      },
    },
    { type: 'code_quality' },
    { type: 'code_scanning', parameters: { code_scanning_tools: [{ tool: 'CodeQL' }] } },
  ];
  const comparison = {
    status: 'ahead',
    merge_base_commit: { sha: base },
    files: [{ filename: 'pnpm-lock.yaml', status: 'modified' }],
    total_commits: 1,
    commits: [
      {
        sha: head,
        author: { id: 49699333 },
        committer: { id: 19864447 },
        commit: { verification: { verified: true }, message: `Update dependencies\n\n${signoff}` },
      },
    ],
  };
  const runs = [
    [
      'codeql.yml',
      'master',
      base,
      'push',
      analyses.map((name) => ({ ...success(name), steps: [success('Perform CodeQL Analysis')] })),
    ],
    [
      'dependabot-policy.yml',
      ref,
      head,
      'pull_request',
      [
        {
          ...success('Verify Dependabot dependencies'),
          steps: [success(receipt), success('Verify the frozen lockfile release ages')],
        },
      ],
    ],
    [
      'ci.yml',
      ref,
      head,
      'pull_request',
      [{ ...success('Setup and Detection'), steps: [success(receipt)] }, success('CI Summary')],
    ],
    [
      'codeql.yml',
      ref,
      head,
      'pull_request',
      analyses.map((name) => ({
        ...success(name),
        steps: [success(receipt), success('Perform CodeQL Analysis')],
      })),
    ],
  ].map(([workflow, branch, sha, event, jobs], index) => ({
    id: index + 10,
    path: `.github/workflows/${workflow}`,
    head_repository: { full_name: repository },
    head_sha: sha,
    head_branch: branch,
    event,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
    jobs: jobs.map((job) => ({ ...job, head_sha: sha, run_attempt: 2 })),
  }));
  return {
    pull,
    rules,
    comparison,
    runs,
    currentMaster: base,
    masterCommit: { commit: { message: 'A manual change' } },
    baseCI: null,
    staleCI: [],
    pendingBaseCodeql: null,
    current: structuredClone(pull),
    beforeApproval: structuredClone(pull),
    afterApproval: structuredClone(pull),
    mergedPull: null,
    ciAfterApproval: null,
    codeqlAfterApproval: null,
    latestRuns: {},
    extraBaseRuns: [],
    existingReviews: [],
    approval: { state: 'APPROVED', commit_id: head },
    merge: { merged: true, sha: merge },
  };
}

function workflowResponse(state, url, route, field, approved) {
  const workflow = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(route)?.[1];
  if (workflow && url.searchParams.get('event') === 'repository_dispatch') {
    const runs =
      workflow === 'ci.yml'
        ? [...state.staleCI, state.baseCI].filter(Boolean)
        : [state.pendingBaseCodeql].filter(Boolean);
    if (field === 'workflow_runs') return runs.filter((run) => run.conclusion === 'success');
    return { workflow_runs: runs.slice(0, 1) };
  }
  if (workflow && field === 'workflow_runs') {
    assert.equal(url.searchParams.get('branch'), 'master');
    assert.equal(url.searchParams.get('status'), 'success');
    return [...state.extraBaseRuns, state.runs[0]];
  }
  if (workflow) {
    assert.equal(url.searchParams.get('event'), 'pull_request');
    assert.equal(url.searchParams.get('per_page'), '1');
    const id = { 'dependabot-policy.yml': 11, 'ci.yml': 12, 'codeql.yml': 13 }[workflow];
    const overrides = approved ? { 12: state.ciAfterApproval, 13: state.codeqlAfterApproval } : {};
    return { workflow_runs: [overrides[id] ?? state.runs.find((entry) => entry.id === id)] };
  }
  const allRuns = [
    ...state.runs,
    ...state.extraBaseRuns,
    ...state.staleCI,
    ...[state.baseCI].filter(Boolean),
  ];
  const runId = /^\/actions\/runs\/(\d+)$/.exec(route)?.[1];
  if (runId) return state.latestRuns[runId] ?? allRuns.find((entry) => entry.id === Number(runId));
  const jobPath = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(route);
  assert.ok(jobPath, `Unexpected GitHub request GET ${route}`);
  assert.equal(jobPath[2], '2');
  return allRuns.find((entry) => entry.id === Number(jobPath[1])).jobs;
}

async function attempt(state, { dryRun = false, writes = [], logs = [] } = {}) {
  let views = 0;
  let approved = false;
  const api = async (path, { method = 'GET', body, field, paginate } = {}) => {
    const url = new URL(path, 'https://api.github.com');
    const route = url.pathname.replace(`/repos/${repository}`, '');
    if (method !== 'GET') writes.push([method, route, body]);
    switch (`${method} ${route}`) {
      case 'GET /rules/branches/master':
        assert.equal(paginate, true, 'Read inherited protections beyond the first page');
        return state.rules;
      case 'GET /git/ref/heads/master':
        return { object: { sha: state.currentMaster } };
      case `GET /commits/${base}`:
        return state.masterCommit;
      case 'GET /pulls':
        return [state.pull];
      case 'GET /pulls/301':
        return [state.current, state.beforeApproval, state.afterApproval, state.mergedPull][
          views++
        ];
      case `GET /compare/${base}...${head}`:
        return state.comparison;
      case 'GET /pulls/301/reviews':
        return state.existingReviews;
      case 'POST /pulls/301/reviews':
        approved = true;
        return state.approval;
      case 'PUT /pulls/301/merge':
        if (state.mergeError) throw state.mergeError;
        return state.merge;
      case 'POST /dispatches':
        if (state.dispatchError) throw state.dispatchError;
        return null;
      default:
        assert.equal(method, 'GET');
        return workflowResponse(state, url, route, field, approved);
    }
  };
  await reconcile({ api, repository, base, dryRun, log: (message) => logs.push(message) });
  return { writes, logs };
}

const approval = ['POST', '/pulls/301/reviews', { commit_id: head, event: 'APPROVE' }];
const squash = [
  'PUT',
  '/pulls/301/merge',
  {
    sha: head,
    merge_method: 'squash',
    commit_title: 'chore(deps): update compatible dependencies (#301)',
    commit_message: `Dependabot-Auto-Merge: 301\n${signoff}`,
  },
];
const dispatch = [
  'POST',
  '/dispatches',
  { event_type: 'dependabot-merged', client_payload: { sha: merge } },
];

test('eligible updates approve, squash and dispatch the exact resulting revision', async () => {
  const result = await attempt(fixture());
  assert.deepEqual(result.writes, [approval, squash, dispatch]);
  assert.deepEqual(result.logs, [`Merged #301 at ${head} into ${merge}.`]);
});

test('dry runs report eligibility without writing', async () => {
  const result = await attempt(fixture(), { dryRun: true });
  assert.deepEqual(result.writes, []);
  assert.deepEqual(result.logs, [`#301 is eligible at ${head}. Dry run.`]);
});

for (const group of ['production', 'vitest', 'security']) {
  test(`an eligible ${group} group can be merged`, async () => {
    const state = fixture();
    const branch = `dependabot/npm_and_yarn/liblzma-${group}-abcdef1234`;
    for (const pull of [state.pull, state.current, state.beforeApproval, state.afterApproval]) {
      pull.head.ref = branch;
    }
    for (const run of state.runs.slice(1)) run.head_branch = branch;
    assert.deepEqual((await attempt(state)).writes, [approval, squash, dispatch]);
  });
}

test('a skipped dispatch cannot hide successful analyses of the same master revision', async () => {
  const state = fixture();
  state.extraBaseRuns = Array.from({ length: 5 }, (_, index) => ({
    ...state.runs[0],
    id: 20 + index,
    event: 'repository_dispatch',
    jobs: [],
  }));
  assert.deepEqual((await attempt(state)).writes, [approval, squash, dispatch]);
});

test('the Actions API supplies scans after the first page', async (t) => {
  const originalUrl = process.env.GITHUB_API_URL;
  process.env.GITHUB_API_URL = 'https://api.github.com';
  t.after(() => {
    if (originalUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = originalUrl;
  });
  const route = `/repos/${repository}/actions/workflows/codeql.yml/runs`;
  const pages = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    pages.push(url.searchParams.get('page'));
    if (url.searchParams.get('page') === '1') {
      return Response.json(
        { workflow_runs: [{ id: 20 }] },
        {
          headers: { Link: `<https://api.github.com${route}?page=2>; rel="next"` },
        }
      );
    }
    return Response.json({ workflow_runs: [{ id: 10 }] });
  });
  assert.deepEqual(await githubApi(route, { field: 'workflow_runs' }), [{ id: 20 }, { id: 10 }]);
  assert.deepEqual(pages, ['1', '2']);
});

const refused = {
  'human author': ({ pull }) => {
    pull.user.id = 42;
  },
  fork: ({ pull }) => {
    pull.head.repo.full_name = 'unrelated/node-liblzma';
  },
  draft: ({ pull }) => {
    pull.draft = true;
  },
  'TypeScript 7': ({ pull }) => {
    pull.head.ref = 'dependabot/npm_and_yarn/typescript-7.0.2';
  },
  'incorrect group identifier': ({ pull }) => {
    pull.head.ref = `${ref}0`;
  },
  'off-scope file alongside the lockfile': ({ comparison, current }) => {
    current.changed_files = 2;
    comparison.files.push({ filename: 'package-lock.json', status: 'modified' });
  },
  'signed commit with a foreign author': ({ comparison }) => {
    comparison.commits[0].author.id = 42;
  },
  'signed commit with a foreign committer': ({ comparison }) => {
    comparison.commits[0].committer.id = 42;
  },
  'partial comparison missing a commit': ({ comparison }) => {
    comparison.total_commits = 2;
  },
  'unsigned commit': ({ comparison }) => {
    comparison.commits[0].commit.verification.verified = false;
  },
  'wrong sign-off': ({ comparison }) => {
    comparison.commits[0].commit.message = 'Update';
  },
  'update restriction still active': ({ rules }) => {
    rules.push({ type: 'update' });
  },
  'non-strict required check': ({ rules }) => {
    rules[0].parameters.strict_required_status_checks_policy = false;
  },
  'wrong status provider': ({ rules }) => {
    rules[0].parameters.required_status_checks[0].integration_id = 42;
  },
  'missing master CodeQL analysis': ({ runs }) => {
    runs[0].jobs.pop();
  },
  'master advanced before reconciliation': (state) => {
    state.currentMaster = merge;
  },
  'skipped age policy': ({ runs }) => {
    runs[1].jobs[0].steps[1].conclusion = 'skipped';
  },
  'neutral CI summary': ({ runs }) => {
    runs[2].jobs[1].conclusion = 'neutral';
  },
  'failed CodeQL workflow': ({ runs }) => {
    runs[3].conclusion = 'failure';
  },
  'pending CodeQL workflow': ({ runs }) => {
    runs[3].status = 'in_progress';
  },
  'missing candidate CodeQL analysis': ({ runs }) => {
    runs[3].jobs.pop();
  },
  'CodeQL jobs from another attempt': ({ runs }) => {
    runs[3].jobs[0].run_attempt = 1;
  },
  'CodeQL receipt for another base': ({ runs }) => {
    runs[3].jobs[0].steps[0].name = `Verify Dependabot revision 301 ${merge} ${head}`;
  },
  'CodeQL analysis step skipped': ({ runs }) => {
    runs[3].jobs[0].steps[1].conclusion = 'skipped';
  },
  'CodeQL analysis job neutral': ({ runs }) => {
    runs[3].jobs[0].conclusion = 'neutral';
  },
  'CI was rerun while reading the old jobs': ({ latestRuns, runs }) => {
    latestRuns[12] = { ...runs[2], run_attempt: 3 };
  },
  'CI against another base': ({ runs }) => {
    runs[2].jobs[0].steps[0].name = `Verify Dependabot revision 301 ${merge} ${head}`;
  },
  'CI receipt for another pull request': ({ runs }) => {
    runs[2].jobs[0].steps[0].name = `Verify Dependabot revision 302 ${base} ${head}`;
  },
  'CodeQL results from a different event': ({ runs }) => {
    runs[3].event = 'push';
  },
  'CodeQL results from a different repository': ({ runs }) => {
    runs[3].head_repository.full_name = 'unrelated/node-liblzma';
  },
  'new nested revisions on an old run': ({ runs }) => {
    runs[2].head_sha = merge;
    runs[2].pull_requests = [{ base: { sha: base }, head: { sha: head } }];
  },
  'updated head before approval': ({ beforeApproval }) => {
    beforeApproval.head.sha = merge;
  },
};

for (const [reason, change] of Object.entries(refused)) {
  test(`no writes for ${reason}`, async () => {
    const state = fixture();
    change(state);
    assert.deepEqual((await attempt(state)).writes, []);
  });
}

test('a base change after approval stops the merge', async () => {
  const state = fixture();
  state.afterApproval.base.sha = merge;
  assert.deepEqual((await attempt(state)).writes, [approval]);
});

test('a replaced CI result after approval stops the merge', async () => {
  const state = fixture();
  state.ciAfterApproval = { ...state.runs[2], status: 'in_progress' };
  assert.deepEqual((await attempt(state)).writes, [approval]);
});

test('a replaced CodeQL result after approval stops the merge', async () => {
  const state = fixture();
  state.codeqlAfterApproval = { ...state.runs[3], conclusion: 'failure' };
  assert.deepEqual((await attempt(state)).writes, [approval]);
});

test('an approval for a different revision stops the merge', async () => {
  const state = fixture();
  state.approval.commit_id = merge;
  assert.deepEqual((await attempt(state)).writes, [approval]);
});

test('a non-approval response for the correct revision stops the merge', async () => {
  const state = fixture();
  state.approval.state = 'COMMENTED';
  assert.deepEqual((await attempt(state)).writes, [approval]);
});

test('a refused merge does not dispatch validation', async () => {
  const state = fixture();
  state.merge.merged = false;
  assert.deepEqual((await attempt(state)).writes, [approval, squash]);
});

test('the GitHub merge precondition can refuse an advanced head', async () => {
  const state = fixture();
  state.mergeError = Object.assign(new Error('Head changed'), { status: 409 });
  const result = await attempt(state);
  assert.deepEqual(result.writes, [approval, squash]);
  assert.deepEqual(result.logs, ['GitHub refused to merge #301: Head changed']);
});

test('a dispatch failure still reports the completed squash', async () => {
  const state = fixture();
  state.dispatchError = new Error('GitHub returned HTTP 503 for POST /dispatches');
  const writes = [];
  const logs = [];
  await assert.rejects(attempt(state, { writes, logs }), state.dispatchError);
  assert.deepEqual(writes, [approval, squash, dispatch]);
  assert.deepEqual(logs, [
    `Merged #301 at ${head} into ${merge}.`,
    `Follow-up CI and CodeQL were not dispatched for ${merge}.`,
  ]);
});

test('recover a confirmed squash after losing the merge response', async () => {
  const state = fixture();
  state.mergeError = new Error('Merge response timed out');
  state.mergedPull = { ...state.pull, merged: true, merge_commit_sha: merge };
  const result = await attempt(state);
  assert.deepEqual(result.writes, [approval, squash, dispatch]);
  assert.deepEqual(result.logs, [
    'Checking whether GitHub merged #301 after an incomplete response.',
    `Merged #301 at ${head} into ${merge}.`,
  ]);
});

for (const [failure, mutate] of Object.entries({
  'still open': (pull) => {
    pull.merged = false;
  },
  'wrong head': (pull) => {
    pull.head.sha = merge;
  },
  'wrong base': (pull) => {
    pull.base.ref = 'release/test';
  },
})) {
  test(`do not dispatch an unconfirmed squash when the pull is ${failure}`, async () => {
    const state = fixture();
    state.mergeError = new Error('Merge response timed out');
    state.mergedPull = { ...structuredClone(state.pull), merged: true, merge_commit_sha: merge };
    mutate(state.mergedPull);
    const writes = [];
    await assert.rejects(attempt(state, { writes }), state.mergeError);
    assert.deepEqual(writes, [approval, squash]);
  });
}

function mergedBaseFixture() {
  const state = fixture();
  state.masterCommit.commit.message = `Dependency update\n\nDependabot-Auto-Merge: 300\n${signoff}`;
  state.baseCI = {
    ...state.runs[0],
    id: 21,
    path: '.github/workflows/ci.yml',
    event: 'repository_dispatch',
    status: 'completed',
    conclusion: 'success',
    jobs: ['CI Summary', 'Code Coverage'].map((name) => ({
      ...success(name),
      head_sha: base,
      run_attempt: 2,
    })),
  };
  return state;
}

const recovery = [
  'POST',
  '/dispatches',
  { event_type: 'dependabot-merged', client_payload: { sha: base } },
];

test('recover missing CI on the current bot squash even when CodeQL is green', async () => {
  const state = mergedBaseFixture();
  state.baseCI = null;
  assert.deepEqual((await attempt(state)).writes, [recovery]);
  assert.deepEqual((await attempt(state, { dryRun: true })).writes, []);
});

test('wait for pending validation and retry failed or incomplete validation', async () => {
  const state = mergedBaseFixture();
  state.baseCI.jobs.pop();
  assert.deepEqual((await attempt(state)).writes, [recovery]);
  state.baseCI.conclusion = 'failure';
  assert.deepEqual((await attempt(state)).writes, [recovery]);
  state.baseCI.status = 'in_progress';
  assert.deepEqual((await attempt(state)).writes, []);
});

test('wait for CodeQL on a bot squash even when full CI is green', async () => {
  const state = mergedBaseFixture();
  state.runs[0].jobs.pop();
  assert.deepEqual((await attempt(state)).writes, [recovery]);
  state.pendingBaseCodeql = {
    ...state.runs[0],
    status: 'in_progress',
    event: 'repository_dispatch',
  };
  assert.deepEqual((await attempt(state)).writes, []);
});

test('a later stale dispatch cannot hide full CI for the exact bot squash', async () => {
  const state = mergedBaseFixture();
  state.staleCI = [{ ...state.baseCI, id: 22, jobs: [] }];
  assert.deepEqual((await attempt(state)).writes, [approval, squash, dispatch]);
});
