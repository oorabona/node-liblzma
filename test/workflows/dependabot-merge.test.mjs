import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcile } from '../../scripts/dependabot-merge.mjs';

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
      analyses.map((name) => ({ ...success(name), steps: [] })),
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
        steps: [success(receipt)],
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
    current: structuredClone(pull),
    beforeApproval: structuredClone(pull),
    afterApproval: structuredClone(pull),
    latestRuns: {},
    extraBaseRuns: [],
    existingReviews: [],
    approval: { state: 'APPROVED', commit_id: head },
    merge: { merged: true, sha: merge },
  };
}

async function attempt(state, { dryRun = false, writes = [], logs = [] } = {}) {
  let views = 0;
  const api = async (path, { method = 'GET', body } = {}) => {
    const url = new URL(path, 'https://api.github.com');
    const route = url.pathname.replace(`/repos/${repository}`, '');
    if (method !== 'GET') writes.push([method, route, body]);
    switch (`${method} ${route}`) {
      case 'GET /rules/branches/master':
        return state.rules;
      case 'GET /git/ref/heads/master':
        return { object: { sha: base } };
      case 'GET /pulls':
        return [state.pull];
      case 'GET /pulls/301':
        return [state.current, state.beforeApproval, state.afterApproval][views++];
      case `GET /compare/${base}...${head}`:
        return state.comparison;
      case 'GET /pulls/301/reviews':
        return state.existingReviews;
      case 'POST /pulls/301/reviews':
        return state.approval;
      case 'PUT /pulls/301/merge':
        if (state.mergeError) throw state.mergeError;
        return state.merge;
      case 'POST /dispatches':
        if (state.dispatchError) throw state.dispatchError;
        return null;
      default: {
        const workflow = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(route)?.[1];
        if (workflow) {
          const run = state.runs.find(
            (entry) =>
              entry.path.endsWith(workflow) &&
              entry.id ===
                (url.searchParams.get('branch') === 'master'
                  ? 10
                  : {
                      'dependabot-policy.yml': 11,
                      'ci.yml': 12,
                      'codeql.yml': 13,
                    }[workflow])
          );
          const priorRuns = url.searchParams.get('branch') === 'master' ? state.extraBaseRuns : [];
          return { workflow_runs: run ? [...priorRuns, run] : priorRuns };
        }
        const runId = /^\/actions\/runs\/(\d+)$/.exec(route)?.[1];
        const allRuns = [...state.runs, ...state.extraBaseRuns];
        if (runId) return state.latestRuns[runId] ?? allRuns.find((entry) => entry.id === Number(runId));
        const jobPath = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(route);
        assert.ok(jobPath, `Unexpected GitHub request ${method} ${route}`);
        assert.equal(jobPath[2], '2');
        return allRuns.find((entry) => entry.id === Number(jobPath[1])).jobs;
      }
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
    commit_message: signoff,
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

test('a skipped dispatch cannot hide successful analyses of the same master revision', async () => {
  const state = fixture();
  state.extraBaseRuns = [{ ...state.runs[0], id: 20, event: 'repository_dispatch', jobs: [] }];
  assert.deepEqual((await attempt(state)).writes, [approval, squash, dispatch]);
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
  'off-scope file': ({ comparison }) => {
    comparison.files[0].filename = 'package-lock.json';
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
  'CI was rerun while reading the old jobs': ({ latestRuns, runs }) => {
    latestRuns[12] = { ...runs[2], run_attempt: 3, status: 'in_progress' };
  },
  'CI against another base': ({ runs }) => {
    runs[2].jobs[0].steps[0].name = `Verify Dependabot revision 301 ${merge} ${head}`;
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

test('an approval for a different revision stops the merge', async () => {
  const state = fixture();
  state.approval.commit_id = merge;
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
