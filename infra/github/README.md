# GitHub branch rules

This OpenTofu configuration manages the two default-branch rulesets of
`oorabona/node-liblzma`. Keep the local state in a private directory outside the
checkout. Git tracks the configuration and provider lockfile.

On Devbox, use the existing state path and supply a GitHub credential that can
administer this repository's rulesets. Use the existing state for routine plans.

```sh
export TF_VAR_github_token="$(gh auth token)"
tofu -chdir=infra/github init -backend-config=path=/data/codex/github-state/node-liblzma.tfstate
tofu -chdir=infra/github plan -var=keep_update_restriction=false
```

`Dependency Policy` enables GitHub's strict branch freshness check for pull
requests targeting the default branch. Push a commit without a skip-CI
directive if GitHub skipped this required check. The auto-merge workflow
separately requires the successful `Verify Dependabot dependencies` job.
`master-cicd-allow` holds the review, signature, code quality and CodeQL rules.

Use an adoption-only override for the REST resources being imported. Set
`prevent_destroy = true` and
`ignore_changes = [data, debug, object_id, ignore_server_additions]`
so API response metadata cannot cause an update.

- For the first deployment, keep `keep_update_restriction=true` and verify
  that the saved plan only imports `master-cicd-allow` and creates `Checked master`.
  Read back the live strict check before removing the override and planning
  with `keep_update_restriction=false`.
- To recover an already deployed configuration, find the live `Checked master`
  ID in the repository's rulesets and add an import block for
  `restapi_object.checked_master` with ID
  `/repos/oorabona/node-liblzma/rulesets/<id>`. Verify that the saved recovery
  plan imports both rulesets with zero changes, creations or deletions.

Rerun the whole dependency-policy, CI or CodeQL workflow when a partial rerun
has not regenerated all the required receipts. Rerun the dependency policy on
the current PR head when a dependency that failed the age check becomes
14 days old.
