# GitHub branch rules

This OpenTofu configuration manages the two default-branch rulesets of
`oorabona/node-liblzma`. Keep the local state in a private directory outside the
checkout. Git tracks the configuration and provider lockfile.

On Devbox, initialize the backend with the existing state path and supply a
GitHub credential that can administer this repository's rulesets.

```sh
export TF_VAR_github_token="$(gh auth token)"
tofu -chdir=infra/github init -backend-config=path=/data/codex/github-state/node-liblzma.tfstate
tofu -chdir=infra/github plan
```

`Dependency Policy` is a required GitHub Actions status with strict branch
freshness. The existing pull request, signature, code quality, and CodeQL rules
are managed by `master-cicd-allow`.
