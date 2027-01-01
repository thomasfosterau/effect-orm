#!/usr/bin/env bash
# Publish the seven library packages at the version Changesets set, then tag
# them. Run by the Release workflow after a "Version Packages" PR merges, or
# by hand for the very first release (see docs/releasing.md). A version
# already on npm is skipped, so a re-run, or a run after a hand publish,
# only tags.
set -euo pipefail

PACKAGES=(core pg sqlite alchemy planetscale model domain)
PACKS="$(mktemp -d)"

pnpm run build
for dir in "${PACKAGES[@]}"; do
  # pnpm pack swaps workspace: and catalog: specifiers for real versions and
  # applies publishConfig; npm publish then does the trusted-publishing OIDC
  # exchange in CI, or uses your npm login by hand.
  (cd "packages/$dir" && pnpm pack --pack-destination "$PACKS" >/dev/null)
done

for dir in "${PACKAGES[@]}"; do
  name="$(node -p "require('./packages/$dir/package.json').name")"
  version="$(node -p "require('./packages/$dir/package.json').version")"
  if npm view "$name@$version" version >/dev/null 2>&1; then
    echo "$name@$version is already on npm, skipping"
    continue
  fi
  tarball="$PACKS/$(echo "${name#@}" | tr '/' '-')-$version.tgz"
  tag="latest"
  if [[ "$version" == *-* ]]; then tag="next"; fi
  npm publish "$tarball" --access public --tag "$tag"
done

# Prints "New tag: ..." lines, which changesets/action turns into GitHub releases.
pnpm changeset tag
