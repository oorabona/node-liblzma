import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubApi } from './dependabot-merge.mjs';

const file = 'pnpm-lock.yaml';
const master = 'heads/master';
const prefix = 'chore/refresh-lockfile-';
const attribution = 'This PR was created automatically by the refresh-lockfile workflow.';
const revision = /^[0-9a-f]{40}$/;
const proposalRef = /^chore\/refresh-lockfile-[0-9a-f]{64}$/;
const bot = (user) => user?.id === 41898282 && user.login === 'github-actions[bot]';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const branchFor = (base, bytes) =>
  prefix + createHash('sha256').update(base).update(bytes).digest('hex');
const lockfileOnly = (files) =>
  Array.isArray(files) && files.length === 1 && files[0].filename === file && files[0].status === 'modified';

const signQuery = `mutation AppendLockfile($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid signature { isValid wasSignedByGitHub } } }
}`;

const verifyQuery = `query VerifyLockfile($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) { ... on Commit { oid signature { isValid wasSignedByGitHub } } }
  }
}`;

const githubSigned = (commit) =>
  commit?.signature?.isValid === true && commit.signature.wasSignedByGitHub === true;

async function graphql(api, query, variables) {
  const response = await api('/graphql', { method: 'POST', body: { query, variables } });
  if (!response?.data || response.errors?.length) throw new Error('GitHub GraphQL request failed.');
  return response.data;
}

function assertSamePull(current, observed) {
  if (
    current?.number !== observed.number ||
    current.state !== observed.state ||
    current.head?.sha !== observed.head.sha ||
    current.head.ref !== observed.head.ref ||
    current.head.repo?.full_name !== observed.head.repo.full_name ||
    current.base?.ref !== observed.base.ref ||
    current.base.repo?.full_name !== observed.base.repo.full_name
  ) {
    throw new Error(`Pull request #${observed.number} changed during reconciliation.`);
  }
}

async function reconcile({ api, repository, base, candidate, failed, push, log }) {
  const [owner, name] = repository.split('/');
  const request = (route, options) => api(`/repos/${repository}${route}`, options);
  const ref = async (path) => {
    const result = await request(`/git/ref/${path}`);
    if (result?.ref !== `refs/${path}` || !revision.test(result.object?.sha)) {
      throw new Error(`GitHub did not confirm ${path}.`);
    }
    return result.object.sha;
  };
  const latest = async () => {
    const actual = await ref(master);
    if (actual !== base) throw new Error(`Master advanced from the checked revision ${base}.`);
  };
  const list = async (query) => {
    const pulls = await request(`/pulls?${query}`, { paginate: true });
    if (!Array.isArray(pulls)) throw new Error('GitHub did not return a pull request inventory.');
    const inventory = [];
    const numbers = new Set();
    for (let pull of pulls) {
      const number = pull?.number;
      if (!Number.isSafeInteger(number) || number < 1 || numbers.has(number)) {
        throw new Error('GitHub returned an ambiguous pull request inventory.');
      }
      if (!pull.head || !pull.base) pull = await request(`/pulls/${number}`);
      if (
        pull?.number !== number ||
        !['open', 'closed'].includes(pull.state) ||
        typeof pull.base?.ref !== 'string' ||
        typeof pull.head?.ref !== 'string' ||
        !revision.test(pull.head.sha)
      ) {
        throw new Error(`GitHub returned an incomplete inventory entry for #${number}.`);
      }
      inventory.push(pull);
      numbers.add(number);
    }
    return inventory;
  };
  const attributed = (pull) =>
    bot(pull.user) &&
    pull.body?.split(/\r?\n/).includes(attribution) &&
    pull.base?.repo?.full_name === repository &&
    pull.base.ref === 'master' &&
    pull.head?.repo?.full_name === repository &&
    proposalRef.test(pull.head.ref);

  async function generatedCommit(sha, branch, expectedBytes) {
    if (!revision.test(sha)) throw new Error('GitHub did not return a valid proposal SHA.');
    const commit = await request(`/commits/${sha}`);
    if (
      commit?.sha !== sha || !Object.hasOwn(commit, 'author') ||
      !Array.isArray(commit.parents) || !Array.isArray(commit.files)
    ) {
      throw new Error(`GitHub did not return complete commit information for ${sha}.`);
    }
    const parent = commit.parents[0]?.sha;
    if (
      !bot(commit.author) ||
      commit.parents?.length !== 1 ||
      !revision.test(parent) ||
      !lockfileOnly(commit.files)
    ) return false;
    const signed = (await graphql(api, verifyQuery, { owner, name, oid: sha })).repository?.object;
    if (signed?.oid !== sha || !Object.hasOwn(signed, 'signature')) {
      throw new Error(`GitHub did not return signature information for ${sha}.`);
    }
    if (!githubSigned(signed)) return false;
    const blob = commit.files[0].sha;
    if (!revision.test(blob)) throw new Error(`GitHub did not return a lockfile blob for ${sha}.`);
    const content = await request(`/git/blobs/${blob}`);
    if (content.sha !== blob || content.encoding !== 'base64' || typeof content.content !== 'string') {
      throw new Error(`GitHub did not return lockfile contents for ${sha}.`);
    }
    const bytes = Buffer.from(content.content, 'base64');
    if (bytes.length !== content.size || bytes.toString('base64') !== content.content.replaceAll('\n', '')) {
      throw new Error(`GitHub returned an incomplete lockfile blob for ${sha}.`);
    }
    return expectedBytes ? parent === base && bytes.equals(expectedBytes) : branchFor(parent, bytes) === branch;
  }

  async function confirmPull(observed) {
    if (!Number.isSafeInteger(observed.number) || observed.number < 1 || !revision.test(observed.head?.sha)) {
      throw new Error('GitHub did not return a valid proposal identity.');
    }
    const pull = await request(`/pulls/${observed.number}`);
    assertSamePull(pull, observed);
    if (!attributed(pull)) return false;
    if (!Number.isSafeInteger(pull.commits) || !Number.isSafeInteger(pull.changed_files)) {
      throw new Error(`GitHub did not return the scope of #${pull.number}.`);
    }
    if (pull.commits !== 1 || pull.changed_files !== 1) return false;
    const files = await request(`/pulls/${pull.number}/files?per_page=2`);
    if (
      !Array.isArray(files) || files.length !== pull.changed_files ||
      files.some(({ filename, status }) => typeof filename !== 'string' || typeof status !== 'string')
    ) {
      throw new Error(`GitHub did not return the file comparison for #${pull.number}.`);
    }
    if (!lockfileOnly(files)) return false;
    return generatedCommit(pull.head.sha, pull.head.ref);
  }

  const branch = failed && failed !== 'none' ? branchFor(base, candidate) : null;

  async function publication() {
    const history = await list(`state=all&base=master&head=${owner}:${branch}`);
    if (history.length > 1) throw new Error(`Ambiguous publication history for ${branch}.`);
    const [existing] = history;
    if (!existing) return { action: 'create' };
    if (existing.head?.ref !== branch || !attributed(existing) || !(await confirmPull(existing))) {
      throw new Error(`The candidate branch ${branch} already has a protected pull request.`);
    }
    if (existing.state === 'open') return { action: 'keep', existing };
    if (existing.state !== 'closed' || typeof existing.closed_at !== 'string') {
      throw new Error(`GitHub did not confirm the state of #${existing.number}.`);
    }
    const events = await request(`/issues/${existing.number}/timeline`, { paginate: true });
    const closure = events.findLast((event) => event.event === 'closed');
    const autoClosed =
      bot(closure?.actor) &&
      Number.isSafeInteger(closure.id) &&
      closure.created_at === existing.closed_at &&
      !existing.merged_at;
    return { action: autoClosed ? 'reopen' : 'preserve', existing, closure: closure?.id };
  }

  async function candidateHead() {
    try {
      return await ref(`heads/${branch}`);
    } catch (error) {
      if (error.status !== 404) throw error;
      return null;
    }
  }

  async function prepareBranch(existing) {
    let head = await candidateHead();
    if (!head && !existing) {
      await latest();
      await request('/git/refs', {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: base },
      });
      head = base;
    }
    if (head === base && !existing) {
      await latest();
      const result = await graphql(api, signQuery, {
        input: {
          branch: { repositoryNameWithOwner: repository, branchName: branch },
          expectedHeadOid: base,
          message: {
            headline: 'chore(deps): refresh lockfile (checks need review)',
            body: 'Signed-off-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>',
          },
          fileChanges: { additions: [{ path: file, contents: candidate.toString('base64') }] },
        },
      });
      const commit = result.createCommitOnBranch?.commit;
      if (!githubSigned(commit)) throw new Error(`GitHub did not sign the commit on ${branch}.`);
      head = commit.oid;
    }
    if (!head || (existing && head !== existing.head.sha) || !(await generatedCommit(head, branch, candidate))) {
      throw new Error(`GitHub did not verify the exact lockfile on ${branch}.`);
    }
    return head;
  }

  await latest();
  if (failed === 'none') {
    base = await push(candidate);
    if (!revision.test(base)) throw new Error('The lockfile push returned an invalid commit SHA.');
    await latest();
  }

  const plan = branch ? await publication() : null;
  const pulls = await list('state=open&base=master');
  if (branch) {
    const sameBranch = pulls.filter(
      (pull) => pull.head?.ref === branch && pull.head.repo?.full_name === repository
    );
    const expected = plan.action === 'keep' ? [plan.existing.number] : [];
    if (sameBranch.length !== expected.length || sameBranch[0]?.number !== expected[0]) {
      throw new Error(`GitHub returned conflicting inventories for ${branch}.`);
    }
  }
  const retire = [];
  for (const pull of pulls) {
    if (
      pull.state === 'open' &&
      pull.head?.repo?.full_name === repository &&
      proposalRef.test(pull.head.ref) &&
      pull.head.ref !== branch &&
      (await confirmPull(pull))
    ) {
      retire.push(pull);
    }
  }
  let head = null;
  if (plan) {
    head = plan.action === 'preserve' ? await candidateHead() : await prepareBranch(plan.existing);
  }
  if (plan?.action === 'preserve' && head && head !== plan.existing.head.sha) {
    throw new Error(`The closed candidate branch ${branch} changed.`);
  }
  if (head && plan.action !== 'preserve') log(`Verified ${branch} at ${head}. The ${failed} check failed.`);

  async function confirmPlan() {
    if (!plan) return;
    const [current, currentHead] = await Promise.all([publication(), candidateHead()]);
    if (
      current.action !== plan.action ||
      current.existing?.number !== plan.existing?.number ||
      current.existing?.head.sha !== plan.existing?.head.sha ||
      current.closure !== plan.closure ||
      currentHead !== head
    ) {
      throw new Error(`Publication state changed for ${branch}.`);
    }
  }

  for (const pull of retire) {
    if (!(await confirmPull(pull))) throw new Error(`Pull request #${pull.number} lost workflow ownership.`);
    await confirmPlan();
    const [current, branchHead] = await Promise.all([
      request(`/pulls/${pull.number}`),
      ref(`heads/${pull.head.ref}`),
      latest(),
    ]);
    assertSamePull(current, pull);
    if (!attributed(current) || branchHead !== pull.head.sha) {
      throw new Error(`Pull request #${pull.number} lost workflow ownership.`);
    }
    const closed = await request(`/pulls/${pull.number}`, { method: 'PATCH', body: { state: 'closed' } });
    assertSamePull(closed, { ...pull, state: 'closed' });
    log(`Closed obsolete lockfile refresh #${pull.number}.`);
  }
  if (!plan) return;
  await confirmPlan();
  if (plan.action === 'preserve' || plan.action === 'keep') {
    log(`Keeping lockfile refresh #${plan.existing.number} ${plan.existing.state}.`);
    return;
  }

  await latest();
  const title = `chore(deps): refresh lockfile (${failed} failed)`;
  const body = `The lockfile was regenerated, but the **${failed}** check failed. Review the changes before merging.\n\n${attribution}`;
  const published = plan.existing
    ? await request(`/pulls/${plan.existing.number}`, { method: 'PATCH', body: { state: 'open' } })
    : await request('/pulls', { method: 'POST', body: { title, body, base: 'master', head: branch } });
  if (
    published?.state !== 'open' || !Number.isSafeInteger(published.number) ||
    !attributed(published) || published.head.sha !== head || published.head.ref !== branch ||
    (plan.existing && published.number !== plan.existing.number)
  ) {
    throw new Error(`GitHub did not confirm publication from ${branch}.`);
  }
  log(`Open lockfile refresh #${published.number}.`);
}

export async function runRefresh(env, { api, git, read, write, log }) {
  if (
    env.GITHUB_REF !== 'refs/heads/master' ||
    !['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) ||
    env.FORCE_CHANGE === 'true'
  ) return;
  const base = env.CHECKED_BASE;
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY) ||
    !revision.test(base) ||
    base !== env.GITHUB_SHA ||
    git(['rev-parse', 'HEAD']) !== base
  ) throw new Error('The checkout does not match the checked master revision.');
  const changed = env.CHANGED === 'true';
  const failed = env.FAILED_CHECK;
  if (
    (changed && !['none', 'build', 'lint', 'typecheck'].includes(failed)) ||
    (!changed && (env.CHANGED !== 'false' || failed !== ''))
  ) throw new Error('The generation job did not report a complete check result.');
  const bytes = read(changed ? env.LOCKFILE_ARTIFACT : file);
  if (bytes.length === 0 || sha256(bytes) !== env.LOCKFILE_DIGEST) {
    throw new Error('The lockfile does not match the generation job digest.');
  }
  const push = (candidate) => {
    write(file, candidate);
    git(['add', '--', file]);
    git([
      '-c', 'user.name=Olivier ORABONA',
      '-c', 'user.email=oorabona@users.noreply.github.com',
      'commit', '--signoff', '-m', 'chore(deps): refresh lockfile for latest transitive dependencies',
    ]);
    if (!git(['show', `HEAD:${file}`], { raw: true }).equals(candidate)) {
      throw new Error('The local commit does not contain the checked lockfile bytes.');
    }
    git(['push', 'origin', 'HEAD:refs/heads/master']);
    return git(['rev-parse', 'HEAD']);
  };
  await reconcile({ api, repository: env.GITHUB_REPOSITORY, base, candidate: bytes, failed, push, log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRefresh(process.env, {
    api: githubApi,
    git: (args, { raw = false } = {}) => {
      const result = execFileSync('git', args);
      return raw ? result : result.toString('utf8').trim();
    },
    read: readFileSync,
    write: writeFileSync,
    log: console.log,
  });
}
