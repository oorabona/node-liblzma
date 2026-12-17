import { pathToFileURL } from 'node:url';

const botId = 49699333;
const webFlowId = 19864447;
const botLogin = 'dependabot[bot]';
const botSignoff = 'Signed-off-by: dependabot[bot] <support@github.com>';
const mergeMarker = 'Dependabot-Auto-Merge';
const actionsApp = 15368;
const baseBranch = 'master';
const policyJob = 'Dependency Policy';
const codeqlJobs = ['actions', 'c-cpp', 'javascript-typescript', 'python'].map(
  (language) => `Analyze (${language})`
);
const dependencyFiles = new Set([
  'package.json',
  'packages/nxz/package.json',
  'packages/tar-xz/package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
]);
const groupPattern = /^dependabot\/npm_and_yarn\/liblzma-(development|production|vitest|security)-[a-f0-9]{10}$/;
const shaPattern = /^[a-f0-9]{40}$/;

export function updateGroup(ref) {
  return groupPattern.exec(ref)?.[1];
}

export function isDependencyFile(path) {
  return dependencyFiles.has(path);
}

export function revisionReceipt(number, base, head) {
  return `Verify Dependabot revision ${number} ${base} ${head}`;
}

export function eligiblePull(pull, repository, base) {
  return (
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    pull.state === 'open' &&
    pull.draft === false &&
    pull.user?.id === botId &&
    pull.user?.login === botLogin &&
    pull.base?.repo?.full_name === repository &&
    pull.base.ref === baseBranch &&
    pull.base.sha === base &&
    pull.head?.repo?.full_name === repository &&
    Boolean(updateGroup(pull.head.ref)) &&
    shaPattern.test(pull.head.sha)
  );
}

export function activeRules(rules) {
  const strict = rules.some(
    (rule) =>
      rule.type === 'required_status_checks' &&
      rule.parameters?.strict_required_status_checks_policy === true &&
      rule.parameters.required_status_checks?.some(
        ({ context, integration_id: integration }) =>
          context === policyJob && integration === actionsApp
      )
  );
  return (
    strict &&
    !rules.some(({ type }) => type === 'update') &&
    rules.some(({ type }) => type === 'required_signatures') &&
    rules.some(
      ({ type, parameters }) =>
        type === 'pull_request' &&
        parameters.require_last_push_approval === true &&
        parameters.require_extra_approval_for_unattributed_changes === true
    ) &&
    rules.some(({ type }) => type === 'code_quality') &&
    rules.some(
      ({ type, parameters }) =>
        type === 'code_scanning' &&
        parameters.code_scanning_tools?.some(({ tool }) => tool === 'CodeQL')
    )
  );
}

function verifiedDiff(comparison, current, base, head) {
  return (
    comparison.status === 'ahead' &&
    comparison.merge_base_commit?.sha === base &&
    comparison.files.length === current.changed_files &&
    comparison.files.some(({ filename }) => filename === 'pnpm-lock.yaml') &&
    comparison.files.every(
      ({ filename, status }) => isDependencyFile(filename) && status === 'modified'
    ) &&
    comparison.commits.length === comparison.total_commits &&
    comparison.commits.at(-1)?.sha === head &&
    comparison.commits.every(
      ({ author, committer, commit }) =>
        author?.id === botId &&
        committer?.id === webFlowId &&
        commit.verification.verified === true &&
        commit.message.split('\n').includes(botSignoff)
    )
  );
}

async function workflowRuns(api, prefix, workflow, { event, ref, sha, successful = !event }) {
  const query = new URLSearchParams({ branch: ref, head_sha: sha });
  const route = `${prefix}/actions/workflows/${workflow}/runs`;
  if (event) query.set('event', event);
  if (!successful) {
    query.set('per_page', '1');
    const { workflow_runs: runs } = await api(`${route}?${query}`);
    return runs;
  }
  query.set('status', 'success');
  return api(`${route}?${query}`, { field: 'workflow_runs' });
}

async function successfulJobs(api, prefix, workflow, run, { repository, event, ref, sha }) {
  if (
    run?.path !== `.github/workflows/${workflow}` ||
    run.head_repository?.full_name !== repository ||
    run.head_sha !== sha ||
    run.head_branch !== ref ||
    (event ? run.event !== event : !['push', 'schedule', 'repository_dispatch'].includes(run.event)) ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    !Number.isSafeInteger(run.id) ||
    !Number.isSafeInteger(run.run_attempt)
  ) {
    return [];
  }
  const jobs = await api(`${prefix}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, {
    field: 'jobs',
  });
  const latest = await api(`${prefix}/actions/runs/${run.id}`);
  if (latest.run_attempt !== run.run_attempt || latest.status !== 'completed' || latest.conclusion !== 'success') {
    return [];
  }
  return jobs.filter(
    (job) =>
      job.head_sha === sha &&
      job.run_attempt === run.run_attempt &&
      job.conclusion === 'success'
  );
}

async function candidateJobs(api, prefix, workflow, ref) {
  const [run] = await workflowRuns(api, prefix, workflow, ref);
  return successfulJobs(api, prefix, workflow, run, ref);
}

function hasJob(jobs, name, ...steps) {
  return jobs.some(
    (job) =>
      job.name === name &&
      steps.every((step) =>
        job.steps?.some(({ name: stepName, conclusion }) => stepName === step && conclusion === 'success')
      )
  );
}

async function passedCandidate(api, prefix, repository, pull) {
  const ref = {
    repository,
    event: 'pull_request',
    ref: pull.head.ref,
    sha: pull.head.sha,
  };
  const receipt = revisionReceipt(pull.number, pull.base.sha, pull.head.sha);
  const [policy, ci, codeql] = await Promise.all([
    candidateJobs(api, prefix, 'dependabot-policy.yml', ref),
    candidateJobs(api, prefix, 'ci.yml', ref),
    candidateJobs(api, prefix, 'codeql.yml', ref),
  ]);
  return (
    hasJob(policy, 'Verify Dependabot dependencies', receipt, 'Verify the frozen lockfile release ages') &&
    hasJob(ci, 'Setup and Detection', receipt) &&
    hasJob(ci, 'CI Summary') &&
    codeqlJobs.every((name) => hasJob(codeql, name, receipt, 'Perform CodeQL Analysis'))
  );
}

async function passedBase(api, prefix, repository, sha) {
  const ref = { repository, ref: baseBranch, sha };
  const workflow = 'codeql.yml';
  const runs = await workflowRuns(api, prefix, workflow, ref);
  for (const run of runs) {
    const jobs = await successfulJobs(api, prefix, workflow, run, ref);
    if (codeqlJobs.every((name) => hasJob(jobs, name, 'Perform CodeQL Analysis'))) return true;
  }
  return false;
}

function dispatchValidation(api, prefix, sha) {
  return api(`${prefix}/dispatches`, {
    method: 'POST',
    body: { event_type: 'dependabot-merged', client_payload: { sha } },
  });
}

async function validateMergedBase(api, prefix, repository, sha, codeqlPassed, dryRun, log) {
  const { commit } = await api(`${prefix}/commits/${sha}`);
  const botMerge = commit.message.split('\n').some((line) => line.startsWith(`${mergeMarker}: `));
  if (!botMerge) return true;

  const ref = { repository, event: 'repository_dispatch', ref: baseBranch, sha };
  if (codeqlPassed) {
    const runs = await workflowRuns(api, prefix, 'ci.yml', { ...ref, successful: true });
    for (const run of runs) {
      const jobs = await successfulJobs(api, prefix, 'ci.yml', run, ref);
      if (hasJob(jobs, 'CI Summary') && hasJob(jobs, 'Code Coverage')) return true;
    }
  }

  log(`Waiting for full CI and CodeQL on Dependabot merge ${sha}.`);
  const [run] = await workflowRuns(api, prefix, 'ci.yml', ref);
  const [scan] = codeqlPassed ? [] : await workflowRuns(api, prefix, 'codeql.yml', ref);
  const pending = [run, scan].some((entry) => entry && entry.status !== 'completed');
  if (!dryRun && !pending) {
    await dispatchValidation(api, prefix, sha);
  }
  return false;
}

async function resolveMergedPull(api, path, repository, head) {
  const pull = await api(path);
  if (
    pull.merged === true &&
    pull.head?.sha === head &&
    pull.base?.repo?.full_name === repository &&
    pull.base.ref === baseBranch &&
    shaPattern.test(pull.merge_commit_sha)
  ) {
    return { merged: true, sha: pull.merge_commit_sha };
  }
}

export async function reconcile({ api, repository, base, dryRun = true, log = console.log }) {
  if (!shaPattern.test(base)) throw new Error('Expected the trusted master revision.');
  const prefix = `/repos/${repository}`;
  const rules = await api(`${prefix}/rules/branches/${baseBranch}`, { paginate: true });
  if (!activeRules(rules)) {
    log('Dependabot auto-merge is paused because the required rules on master are not active.');
    return;
  }

  const master = await api(`${prefix}/git/ref/heads/${baseBranch}`);
  if (master.object?.sha !== base) {
    log('Master advanced before reconciliation.');
    return;
  }
  const codeqlPassed = await passedBase(api, prefix, repository, base);
  if (!(await validateMergedBase(api, prefix, repository, base, codeqlPassed, dryRun, log))) return;
  if (!codeqlPassed) {
    log('Waiting for CodeQL on the current master revision.');
    return;
  }

  const pulls = await api(`${prefix}/pulls?state=open&base=${baseBranch}`, { paginate: true });
  let eligible = 0;
  for (const pull of pulls) {
    if (!eligiblePull(pull, repository, base)) continue;
    const prPath = `${prefix}/pulls/${pull.number}`;
    const head = pull.head.sha;
    const current = await api(prPath);
    if (!eligiblePull(current, repository, base) || current.head.sha !== head) continue;
    const comparison = await api(`${prefix}/compare/${base}...${head}`);
    if (!verifiedDiff(comparison, current, base, head)) continue;
    if (dryRun) {
      if (await passedCandidate(api, prefix, repository, current)) {
        eligible += 1;
        log(`#${pull.number} is eligible at ${head}. Dry run.`);
      }
      continue;
    }

    const reviews = await api(`${prPath}/reviews`, { paginate: true });
    const approved = reviews.some(
      (review) =>
        review.commit_id === head &&
        review.user?.login === 'github-actions[bot]' &&
        review.state === 'APPROVED'
    );
    if (!approved) {
      if (!(await passedCandidate(api, prefix, repository, current))) continue;
      const beforeApproval = await api(prPath);
      if (!eligiblePull(beforeApproval, repository, base) || beforeApproval.head.sha !== head) {
        continue;
      }
      let approval;
      try {
        approval = await api(`${prPath}/reviews`, {
          method: 'POST',
          body: { commit_id: head, event: 'APPROVE' },
        });
      } catch (error) {
        if (error.status !== 422) throw error;
        log(`GitHub refused to approve #${pull.number}: ${error.message}`);
        continue;
      }
      if (approval.state !== 'APPROVED' || approval.commit_id !== head) continue;
    }

    const latest = await api(prPath);
    if (!eligiblePull(latest, repository, base) || latest.head.sha !== head) continue;
    if (!(await passedCandidate(api, prefix, repository, latest))) continue;
    eligible += 1;

    let merge;
    try {
      merge = await api(`${prPath}/merge`, {
        method: 'PUT',
        body: {
          sha: head,
          merge_method: 'squash',
          commit_title: `chore(deps): update compatible dependencies (#${pull.number})`,
          commit_message: `${mergeMarker}: ${pull.number}\n${botSignoff}`,
        },
      });
    } catch (error) {
      if ([405, 409].includes(error.status)) {
        log(`GitHub refused to merge #${pull.number}: ${error.message}`);
        continue;
      }
      if (error.status && error.status < 500) throw error;
      log(`Checking whether GitHub merged #${pull.number} after an incomplete response.`);
      merge = await resolveMergedPull(api, prPath, repository, head);
      if (!merge) throw error;
    }
    if (merge.merged !== true) {
      log(`GitHub did not merge #${pull.number}.`);
      continue;
    }
    log(`Merged #${pull.number} at ${head} into ${merge.sha}.`);
    if (!shaPattern.test(merge.sha)) throw new Error('GitHub omitted the resulting merge revision.');
    try {
      await dispatchValidation(api, prefix, merge.sha);
    } catch (error) {
      log(`Follow-up CI and CodeQL were not dispatched for ${merge.sha}.`);
      throw error;
    }
    return;
  }
  if (eligible === 0) log('No Dependabot pull request passed all merge checks.');
}

export async function githubApi(route, { method = 'GET', body, field, paginate = false } = {}) {
  const url = new URL(route, process.env.GITHUB_API_URL);
  if (field || paginate) url.searchParams.set('per_page', '100');
  const items = [];
  for (let page = 1; ; page += 1) {
    if (field || paginate) url.searchParams.set('page', String(page));
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`GitHub returned HTTP ${response.status} for ${method} ${route}`), {
        status: response.status,
      });
    }
    if (response.status === 204) return null;
    const data = await response.json();
    if (!field && !paginate) return data;
    items.push(...(field ? data[field] : data));
    if (!response.headers.get('link')?.includes('rel="next"')) return items;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reconcile({
    api: githubApi,
    repository: process.env.GITHUB_REPOSITORY,
    base: process.env.GITHUB_SHA,
    dryRun: process.env.DRY_RUN !== 'false',
  });
}
