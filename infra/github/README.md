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

If recovering without state, adopt the live rules in a separate saved plan
with the default `keep_update_restriction=true`. While importing a ruleset with
the REST provider, use an adoption-only override with `prevent_destroy = true`
and `ignore_changes = [data, debug, object_id, ignore_server_additions]`
so API response metadata cannot cause an update. Check that the adoption plan
has zero changes and removes nothing. Read back the live strict check before
removing the override and planning with `keep_update_restriction=false`.
