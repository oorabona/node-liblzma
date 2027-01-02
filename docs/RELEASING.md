# Release Process

This document describes how the three packages of this repository are released. Each package has its own version, and one run releases one package.

| Package | Directory | Git tag and GitHub Release | Prebuilt binaries | Published from |
|---------|-----------|----------------------------|-------------------|----------------|
| `node-liblzma` | repository root | Yes | Yes | The release tag |
| `tar-xz` | `packages/tar-xz` | No | No | `master` |
| `@oorabona/nxz` | `packages/nxz` | No | No | `master` |

When a change spans several packages, release them in this order: `node-liblzma`, `tar-xz`, `@oorabona/nxz`. Each one depends on those before it.

## Overview

```mermaid
graph LR
    subgraph "Standard Release"
        R[release.yml<br><i>one target package</i>] -->|node-liblzma| BA[build-artifacts.yml<br><i>Linux, macOS, Windows</i>]
        BA --> P[publish.yml<br><i>one npm package, OIDC</i>]
        R -->|tar-xz or nxz| P
    end

    subgraph "Emergency"
        MR[manual-release.yml<br><i>existing tag</i>] --> BA2[build-artifacts.yml]
        BA2 --> P2[publish.yml]
    end

    subgraph "Standalone"
        PR[pre-release.yml<br><i>alpha / beta / rc</i>]
    end

    style R fill:#4CAF50,color:#fff
    style MR fill:#FF9800,color:#fff
    style PR fill:#2196F3,color:#fff
```

## Standard Release

**Workflow:** `release.yml` (manual trigger via GitHub Actions UI)

This is the primary release path. It releases the package selected in `target_package`.

> **First-time bootstrap (only once per new package).** OIDC trusted publishing requires the package to already exist on npm before `publish.yml` can publish it via the workflow. For a brand-new package (e.g. when introducing `@oorabona/nxz`), the maintainer must run a one-time manual publish locally that mirrors `publish.yml`'s pack-then-publish flow:
>
> ```bash
> # From the repo root
> pnpm install --frozen-lockfile
> pnpm build && pnpm -r --filter './packages/*' run build  # root + all workspace pkgs (a workspace pkg's build depends on root lib/)
> TARBALL=$(cd packages/<pkg-dir> && pnpm pack --pack-destination /tmp | tail -1)
> npm publish "$TARBALL" --access public        # may prompt for OTP
> ```
>
> The `pnpm pack` step is essential: it rewrites `workspace:` protocol dependencies to concrete versions in the tarball. A bare `npm publish` from the package directory would publish broken metadata. After the publish succeeds, configure the trusted publisher on npmjs.com (`Repository: oorabona/node-liblzma`, `Workflow: publish.yml`). Subsequent releases of that package then flow through `release.yml` → OIDC normally.

### Inputs

| Input | Type | Description |
|-------|------|-------------|
| `increment` | choice: patch / minor / major | Semver bump type |
| `target_package` | choice: `node-liblzma` / `tar-xz` / `@oorabona/nxz` | Package to release |
| `skip_npm` | boolean | Skip npm publish. The release commit is still pushed, with the tag and GitHub Release for `node-liblzma`. |

### Steps

For every package:

1. **Bump version** — The release hook moves manually written `[Unreleased]` notes and entries generated from conventional commits into the new version's entry in the package's `CHANGELOG.md`.
2. **Commit and push** — The commit is signed with GPG key `B98806DCD4E29D4D` and pushed to `master`.

For `node-liblzma` only:

3. **Tag** — The signed tag `vX.Y.Z` is pushed.
4. **GitHub Release** — It is created with generated release notes.
5. **Prebuilt binaries** — `build-artifacts.yml` builds them and attaches them to the GitHub Release.

Then, for every package:

6. **Publish to npm** — `publish.yml` is started for the selected package.

`publish.yml` is started even if a prebuild job failed, and its own run does not check that every platform is present. After a `node-liblzma` release, check that the GitHub Release has the three archives: `linux-x64`, `darwin-arm64` and `win32-x64`.

### How to run

1. Go to **Actions** → **Release** → **Run workflow**
2. Select the semver increment and the target package
3. Optionally check "Skip npm publish" to omit the registry upload
4. Click **Run workflow**

## Emergency Release

**Workflow:** `manual-release.yml` (manual trigger, `node-liblzma` only)

Use this when a `node-liblzma` tag already exists but the release pipeline failed partway through (e.g., GitHub Release wasn't created, prebuilds weren't built, or npm publish failed).

### When to use

- `release.yml` partially failed after creating the tag
- You created a tag manually and need to complete the release
- You need to re-run build + publish for an existing tag

### Inputs

| Input | Type | Description |
|-------|------|-------------|
| `tag` | string | Existing git tag (e.g., `v3.2.0`) |
| `skip_npm` | boolean | Skip npm publish |

### Steps

1. Checks out the given tag
2. Creates GitHub Release
3. Builds prebuilds for all platforms
4. Triggers `publish.yml`

## Pre-release

**Workflow:** `pre-release.yml` (manual trigger)

For publishing alpha, beta, or release candidate versions of `node-liblzma`.

### Inputs

| Input | Type | Description |
|-------|------|-------------|
| `prerelease-type` | choice: alpha / beta / rc | npm dist-tag |
| `version` | string | Full version (e.g., `3.3.0-alpha.1`) |

### Steps

1. Runs tests and type-check
2. Builds N-API prebuilt binaries (Node-version-independent) for linux-x64, darwin-arm64, win32-x64
3. Publishes to npm with the selected dist-tag (`alpha`, `beta` or `rc`)
4. Creates an unsigned tag `v<version>` and a GitHub pre-release. The version change is not committed to `master`.

### Installing a pre-release

```bash
npm install node-liblzma@alpha    # or @beta, @rc
```

## Recovery

If npm publish fails, run `publish.yml` again via **Actions → Publish → Run workflow**:

- **`node-liblzma`:** select it as the target package and enter the release tag.
- **`tar-xz` or `@oorabona/nxz`:** select the package and leave the tag empty. The workflow publishes the current state of `master`, so check first that it has no later change you do not want to publish.

A version that is already on npm is skipped.

## Publishing details

- **Authentication:** OIDC trusted publishing (no npm token needed)
- **Node.js:** v24+ required in `publish.yml` (npm >= 11.5.1 for OIDC)
- **Provenance:** All packages published with `--provenance` attestation
- **Idempotent:** Already-published versions are skipped (safe re-runs)
- **Workspace protocol:** `pnpm pack` resolves `workspace:` dependencies of `tar-xz` and `@oorabona/nxz` before `npm publish`

## Supporting Workflows

| Workflow | Trigger | Purpose |
|----------|---------|---------|
| `ci.yml` | Push to `master` or `release/**`, PR, manual | Tests, lint, coverage. Smart smoke/full matrix selection. Skipped when only documentation changes |
| `build-artifacts.yml` | Called by release/manual-release, manual | Prebuilt binaries for Linux x64, macOS arm64 and Windows x64 |
| `check-xz-updates.yml` | Daily (03:00 UTC), manual | Tests and proposes bundled XZ updates |
| `docs.yml` | Release published, doc changes | Builds and deploys docs to GitHub Pages |
| `build-wasm.yml` | WASM file changes | Isolated WASM build with size gate (< 100KB gzipped) |

### check-xz-updates.yml

The daily check compares the upstream stable release with `xz-version.json`. A newer release is eligible 14 days after its publication timestamp. The run summary shows the eligibility date while the release ages. For an eligible candidate, CI builds against bundled liblzma and runs the native compatibility tests. A successful ordinary proposal is signed by `github-actions[bot]` and can use auto-merge after GitHub verifies the commit.

For a security release that needs to land sooner, dispatch **Check XZ Updates** on the default branch with the exact upstream tag and its GitHub Security Advisory ID. The advisory must be published by the XZ project, remain active, and identify the candidate as a patched version. The same compatibility tests gate the proposal. Set `create_pr` to `false` for a test-only run without a PR or issue.

The security proposal opens as a signed draft PR. Before taking it out of draft, verify that the advisory applies to the bundled liblzma and that the run tested the right tag. For either kind of proposal, approve any pending GitHub Actions runs. Before merging an exception, recheck the advisory, obtain approval on the current head, and verify that CI, CodeQL, and any other required checks passed on that head. Use `gh pr merge <PR> --squash --match-head-commit <approved-sha>` to merge that commit. The run summary and PR link to the advisory.

## Secrets & Prerequisites

| Secret | Required | Used in | Purpose |
|--------|----------|---------|---------|
| `RELEASE_PAT` | Yes | release | Check out the repository and push the release commit and tag |
| `GPG_PRIVATE_KEY` | Yes | release | GPG-sign commits and tags |
| `GITHUB_TOKEN` | Auto | All workflows | GitHub API access |
| `CODECOV_TOKEN` | Yes | ci (coverage) | Upload coverage reports |

### OIDC Trusted Publishing

Normal releases use npm OIDC trusted publishing — no npm token is stored as a secret. This requires:
- `id-token: write` permission in the workflow
- `registry-url: 'https://registry.npmjs.org'` in setup-node
- Node.js 24+ (npm >= 11.5.1)
- Each package must be configured for trusted publishing on npmjs.com

### GPG Signing

Commits and tags created by `release.yml` are signed with GPG key `B98806DCD4E29D4D`. The `crazy-max/ghaction-import-gpg` action configures git to use the key automatically. Committer identity: `Olivier ORABONA <oorabona@users.noreply.github.com>`.

## Troubleshooting

### OIDC publish fails

- Verify `id-token: write` permission is set
- Ensure Node.js version is 24+ (npm OIDC requires >= 11.5.1)
- Publish workflow must be triggered via `workflow_dispatch` (not `workflow_call`) — the OIDC token includes the workflow filename, and `workflow_call` makes the *caller* appear in the token instead

### Prebuilds missing from npm package

- Verify `prebuilds/` is listed in `package.json` `"files"` array
- Check that `build-artifacts.yml` completed successfully and uploaded assets to the GitHub Release
- Run `npm pack --dry-run | grep prebuilds` to verify tarball contents

### GITHUB_TOKEN doesn't trigger other workflows

Actions performed by `GITHUB_TOKEN` don't trigger other GitHub workflows. This is why:
- `release.yml` uses `gh workflow run` (creates a new workflow_dispatch event) instead of relying on release events
- `manual-release.yml` exists as a fallback for when automated chains break
