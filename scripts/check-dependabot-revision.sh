#!/usr/bin/env bash
set -euo pipefail

actual=$(git rev-parse HEAD)
parents=$(git cat-file commit "$actual" | sed -n '/^$/q; s/^parent //p')
if [[ "$actual" != "$GITHUB_SHA" || "$parents" != "$(printf '%s\n%s' "$BASE_SHA" "$HEAD_SHA")" ]]; then
  echo 'The checkout does not match the two parents of the pull request test merge.' >&2
  exit 1
fi
