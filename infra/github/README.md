# GitHub branch rules

This OpenTofu configuration manages the two default-branch rulesets of
`oorabona/node-liblzma`. Keep the local state in a private directory outside the
checkout. Git tracks the configuration and provider lockfile.

On Devbox, use the existing state path and supply a GitHub credential that can
administer this repository's rulesets. Use the existing state for routine plans.

```sh
export TF_VAR_github_token="$(gh auth token)"
tofu -chdir=infra/github init -backend-config=path=/data/codex/github-state/node-liblzma.tfstate
tofu -chdir=infra/github plan
```

`Dependency Policy` enables GitHub's strict branch freshness check for all pull
requests. The auto-merge workflow separately requires the successful
`Verify Dependabot dependencies` job. `master-cicd-allow` holds the review,
signature, code quality and CodeQL rules.

If recovering without state, first adopt live rules without updating or
replacing them. Verify the approved plan and read back the active strict check
before applying any change to the update restriction.
