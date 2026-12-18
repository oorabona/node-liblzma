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
    return pulls;
  };
  const attributed = (pull) =>
    bot(pull.user) &&
    pull.body?.trimEnd().endsWith(`\n${attribution}`) &&
    pull.base?.repo?.full_name === repository &&
    pull.base.ref === 'master' &&
    pull.head?.repo?.full_name === repository &&
    proposalRef.test(pull.head.ref);

  async function generatedCommit(sha, branch, expectedBytes) {
    if (!revision.test(sha)) throw new Error('GitHub did not return a valid proposal SHA.');
    const commit = await request(`/commits/${sha}`);
    const parent = commit.parents?.[0]?.sha;
    if (
      commit.sha !== sha ||
      !bot(commit.author) ||
      commit.parents?.length !== 1 ||
      !revision.test(parent) ||
      !lockfileOnly(commit.files)
    ) return false;
    const signed = await graphql(api, verifyQuery, { owner, name, oid: sha });
    if (signed.repository?.object?.oid !== sha || !githubSigned(signed.repository.object)) {
      return false;
    }
    const content = await request(`/contents/${file}?ref=${sha}`);
    if (content.encoding !== 'base64' || typeof content.content !== 'string') {
      throw new Error(`GitHub did not return lockfile contents for ${sha}.`);
    }
    const bytes = Buffer.from(content.content, 'base64');
    return (
      bytes.length === content.size &&
      bytes.toString('base64') === content.content.replaceAll('\n', '') &&
      (expectedBytes ? parent === base && bytes.equals(expectedBytes) : branchFor(parent, bytes) === branch)
    );
  }

  async function confirmPull(observed) {
    if (!Number.isSafeInteger(observed.number) || observed.number < 1 || !revision.test(observed.head?.sha)) {
      throw new Error('GitHub did not return a valid proposal identity.');
    }
    const pull = await request(`/pulls/${observed.number}`);
    assertSamePull(pull, observed);
    if (!attributed(pull)) return false;
    if (pull.state === 'open') {
      if (pull.commits !== 1 || pull.changed_files !== 1) return false;
      const files = await request(`/pulls/${pull.number}/files?per_page=2`);
      if (!lockfileOnly(files)) return false;
    }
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

  async function prepareBranch(existing) {
    let head;
    try {
      head = await ref(`heads/${branch}`);
    } catch (error) {
      if (error.status !== 404 || existing) throw error;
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
    if ((existing && head !== existing.head.sha) || !(await generatedCommit(head, branch, candidate))) {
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
    const sameBranch = pulls.find(
      (pull) => pull.head?.ref === branch && pull.head.repo?.full_name === repository
    );
    if (sameBranch?.number !== (plan.action === 'keep' ? plan.existing.number : undefined)) {
      throw new Error(`GitHub returned conflicting inventories for ${branch}.`);
    }
  }
  const retire = [];
  for (const pull of pulls) {
    if (pull.state === 'open' && attributed(pull) && pull.head.ref !== branch && (await confirmPull(pull))) {
      retire.push(pull);
    }
  }
  const head = plan && plan.action !== 'preserve' ? await prepareBranch(plan.existing) : null;
  if (head) log(`Verified ${branch} at ${head}. The ${failed} check failed.`);

  for (const pull of retire) {
    if (!(await confirmPull(pull))) throw new Error(`Pull request #${pull.number} lost workflow ownership.`);
    const [current] = await Promise.all([request(`/pulls/${pull.number}`), latest()]);
    assertSamePull(current, pull);
    if (!attributed(current)) throw new Error(`Pull request #${pull.number} lost workflow ownership.`);
    const closed = await request(`/pulls/${pull.number}`, { method: 'PATCH', body: { state: 'closed' } });
    assertSamePull(closed, { ...pull, state: 'closed' });
    log(`Closed obsolete lockfile refresh #${pull.number}.`);
  }
  if (!plan) return;
  if (plan.action === 'preserve' || plan.action === 'keep') {
    log(`Keeping lockfile refresh #${plan.existing.number} ${plan.existing.state}.`);
    return;
  }

  const current = await publication();
  if (
    current.action !== plan.action ||
    current.existing?.number !== plan.existing?.number ||
    current.closure !== plan.closure ||
    (current.existing && current.existing.head.sha !== head) ||
    (await ref(`heads/${branch}`)) !== head
  ) {
    throw new Error(`Publication state changed for ${branch}.`);
  }
  await latest();
  const title = `chore(deps): refresh lockfile (${failed} failed)`;
  const body = `The lockfile was regenerated, but the **${failed}** check failed. Review the changes before merging.\n\n${attribution}`;
  const published = current.existing
    ? await request(`/pulls/${current.existing.number}`, { method: 'PATCH', body: { state: 'open' } })
    : await request('/pulls', { method: 'POST', body: { title, body, base: 'master', head: branch } });
  if (published?.state !== 'open' || !attributed(published) || published.head.sha !== head) {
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
    git(['push', 'origin', 'HEAD:refs/heads/master']);
    return git(['rev-parse', 'HEAD']);
  };
  await reconcile({ api, repository: env.GITHUB_REPOSITORY, base, candidate: bytes, failed, push, log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRefresh(process.env, {
    api: githubApi,
    git: (args) => execFileSync('git', args, { encoding: 'utf8' }).trim(),
    read: readFileSync,
    write: writeFileSync,
    log: console.log,
  });
}
