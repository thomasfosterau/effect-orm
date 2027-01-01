# Releasing

Seven packages are published to npm, always at the same version:

| Package                                  | Directory              |
| ---------------------------------------- | ---------------------- |
| `@thomasfosterau/effect-orm`             | `packages/core`        |
| `@thomasfosterau/effect-orm-pg`          | `packages/pg`          |
| `@thomasfosterau/effect-orm-sqlite`      | `packages/sqlite`      |
| `@thomasfosterau/effect-orm-alchemy`     | `packages/alchemy`     |
| `@thomasfosterau/effect-orm-planetscale` | `packages/planetscale` |
| `@thomasfosterau/effect-orm-model`       | `packages/model`       |
| `@thomasfosterau/effect-orm-domain`      | `packages/domain`      |

`@thomasfosterau/effect-orm-integration` is test-only and stays private.

## Build

`pnpm run build` compiles each package's `src` to `lib` (JavaScript, declarations and maps) with `tsc -b tsconfig.build.json`. In the workspace, `exports` point at `src/*.ts`, so tests and type checks need no build; `publishConfig.exports` points the published package at `lib`. Each package ships `lib` and `src`, so declaration maps resolve to the source.

## Changesets

Versions and changelogs come from [Changesets](https://github.com/changesets/changesets). The seven packages are one **fixed** group (`.changeset/config.json`): every release bumps all of them to the same version, even a package with no changes of its own.

A PR that changes a published package adds a changeset:

```sh
pnpm changeset   # pick the packages and the bump (patch, minor, major), describe the change
```

That writes `.changeset/<name>.md`; commit it with the PR. A PR with no user-facing change needs none.

## Release

The **Release** workflow (`.github/workflows/release.yml`) runs on every push to `trunk`, and only there. A `select` job picks the mode; the `version` job opens the PR, and the `publish` job, the only one with `id-token: write`, runs in the `npm` environment. Every action is pinned to a commit SHA (Dependabot moves the pins), checkouts keep no credentials, and installs restore no cache and run no dependency lifecycle scripts (`--ignore-scripts`).

1. While changesets are pending, it opens or updates a **Version Packages** PR. That PR applies them: one new version for all seven packages, and their `CHANGELOG.md`s.
2. Merging that PR runs the workflow again. With nothing pending, it runs `pnpm run release` (`scripts/release.sh`): it builds, packs each package (pnpm replaces `workspace:` and `catalog:` with real versions and applies `publishConfig`), publishes each tarball with `npm publish`, skipping a version already on npm, and pushes a git tag and GitHub release per package.

A prerelease version (`0.2.0-rc.1`, from `pnpm changeset pre enter rc`) is published under the `next` dist-tag, anything else under `latest`.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): npm exchanges the job's GitHub OIDC token for a short-lived publish token, so no npm token is stored in GitHub. Each package's trusted publisher names this repository, `release.yml` and the `npm` environment, which only the `publish` job uses.

The Version Packages PR is opened by `github-actions[bot]`, so GitHub holds CI on it for approval: its runs wait at "action required" until someone approves them in the Actions tab. CI is required by the `Trunk` ruleset, so the PR can't merge until its runs are approved and pass. It only changes versions and changelogs; CI has already run on everything it releases.

## Repository settings

[`alchemy.run.ts`](../alchemy.run.ts) declares the `npm` environment (deployments from `trunk` only, no required reviewers, since merging the version PR is the approval), the `trunk` and release-tag rulesets, immutable releases, Dependabot alerts, private vulnerability reporting and secret scanning with push protection. The owner runs it, never CI or an agent:

```sh
vp run github:plan     # what differs from the live settings
vp run github:deploy   # applies it
```

Both need a `GITHUB_TOKEN` with admin access to this repository, and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the state store, from the environment or an untracked `.env`. A later plan shows any setting changed by hand.

## First publish / new package

For the initial release, first enable **Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests**. Merge the PR containing the first-release changeset so the workflow opens the **Version Packages** PR, then check out `changeset-release/trunk`; merge nothing else into `trunk` until the Version Packages PR is merged.

npm can attach a Trusted Publisher only to a package that already exists. Check out the Version Packages PR head and confirm which package versions are absent from npm. Use the repository-pinned `pnpm` for installation, building and packing; use the npm CLI only for login, tarball publication and logout. Publish **only the unpublished package(s)**. Do not use the release task for this manual step: it can publish other unpublished packages and create local tags.

```sh
git fetch origin && git checkout changeset-release/trunk
pnpm install --frozen-lockfile
pnpm run build
PACK_DIR="$PWD/.first-publish"
mkdir -p "$PACK_DIR"
(cd <package-directory> && pnpm pack --pack-destination "$PACK_DIR")
npm login
npm publish "$PACK_DIR/<tarball>" --access public
npm logout
```

Run from the repository root. Replace `<package-directory>` with only the unpublished package's directory (for example `packages/core`) and `<tarball>` with the filename printed by `pnpm pack`. For the initial release, repeat only these pack, login, publish and logout steps for each of the seven unpublished packages; for a later package, repeat them only for that package. Never republish a version already on npm.

Do not push local tags, including with `git push origin --tags`. After the Version Packages PR merges, the release workflow skips versions already on npm and creates the tags and GitHub releases.

After the first publish creates the npm package, configure its Trusted Publisher on npmjs.com for GitHub Actions: repository `thomasfosterau/effect-orm`, workflow `release.yml`, environment `npm`. Under **Allowed actions**, enable **Allow `npm publish` / Direct publishing**. npm defaults new Trusted Publishers to staged publishing only; without this setting, the release workflow fails with `403 OIDC permission denied for this action`. Configure the Trusted Publisher within 2 days of running the release workflow so it does not expire; a new unused binding expires after 2 days.

Merge the Version Packages PR after configuring the Trusted Publisher. The workflow sees the manually published versions on npm, skips them, and creates the tags and GitHub releases on `trunk`. A package added later repeats only the pack/publish commands for that unpublished package and configures its Trusted Publisher before that PR merges.
