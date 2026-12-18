# Releasing

Six packages are published to npm, always at the same version:

| Package                                  | Directory              |
| ---------------------------------------- | ---------------------- |
| `@thomasfosterau/effect-orm`             | `packages/core`        |
| `@thomasfosterau/effect-orm-pg`          | `packages/pg`          |
| `@thomasfosterau/effect-orm-sqlite`      | `packages/sqlite`      |
| `@thomasfosterau/effect-orm-alchemy`     | `packages/alchemy`     |
| `@thomasfosterau/effect-orm-planetscale` | `packages/planetscale` |
| `@thomasfosterau/effect-orm-domain`      | `packages/domain`      |

`@thomasfosterau/effect-orm-integration` is test-only and stays private.

## Build

`pnpm run build` compiles each package's `src` to `lib` (JavaScript, declarations and maps) with `tsc -b tsconfig.build.json`. In the workspace, `exports` point at `src/*.ts`, so tests and type checks need no build; `publishConfig.exports` points the published package at `lib`. Each package ships `lib` and `src`, so declaration maps resolve to the source.

## Changesets

Versions and changelogs come from [Changesets](https://github.com/changesets/changesets). The six packages are one **fixed** group (`.changeset/config.json`): every release bumps all of them to the same version, even a package with no changes of its own.

A PR that changes a published package adds a changeset:

```sh
pnpm changeset   # pick the packages and the bump (patch, minor, major), describe the change
```

That writes `.changeset/<name>.md`; commit it with the PR. A PR with no user-facing change needs none.

## Release

The **Release** workflow (`.github/workflows/release.yml`) runs on every push to `trunk`, and only there. A `select` job picks the mode; the `version` job opens the PR, and the `publish` job, the only one with `id-token: write`, runs in the `npm` environment. Every action is pinned to a commit SHA (Dependabot moves the pins), checkouts keep no credentials, and installs restore no cache and run no dependency lifecycle scripts (`--ignore-scripts`).

1. While changesets are pending, it opens or updates a **Version Packages** PR. That PR applies them: one new version for all six packages, and their `CHANGELOG.md`s.
2. Merging that PR runs the workflow again. With nothing pending, it runs `pnpm run release` (`scripts/release.sh`): it builds, packs each package (pnpm replaces `workspace:` and `catalog:` with real versions and applies `publishConfig`), publishes each tarball with `npm publish`, skipping a version already on npm, and pushes a git tag and GitHub release per package.

A prerelease version (`0.2.0-rc.1`, from `pnpm changeset pre enter rc`) is published under the `next` dist-tag, anything else under `latest`.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): npm exchanges the job's GitHub OIDC token for a short-lived publish token, so no npm token is stored in GitHub. Each package's trusted publisher names this repository, `release.yml` and the `npm` environment, which only the `publish` job uses. Restrict that environment to `trunk` (Settings, Environments, `npm`, Deployment branches and tags).

The Version Packages PR is opened by `github-actions[bot]`, so GitHub holds CI on it for approval: its runs wait at "action required" until someone approves them in the Actions tab. CI is required by the `Trunk` ruleset, so the PR can't merge until its runs are approved and pass. It only changes versions and changelogs; CI has already run on everything it releases.

## First release

npm can only add a trusted publisher to a package that already exists, so the first version is published by hand:

1. In the repository's Settings, Actions, General, Workflow permissions, tick **Allow GitHub Actions to create and approve pull requests**. Without it, changesets/action pushes `changeset-release/trunk` but fails to open the PR.
2. Merge a PR that includes `.changeset/first-release.md` (a minor bump: `0.1.0`). The workflow opens the **Version Packages** PR; its publish step can't run yet. Merge nothing else into `trunk` until step 5.
3. Check out the Version Packages branch, log in to npm as the owner, and publish from it:

   ```sh
   git fetch origin && git checkout changeset-release/trunk
   pnpm install --frozen-lockfile
   npm login
   pnpm run release   # builds and publishes all five at 0.1.0 (npm asks for 2FA per package)
   ```

   Don't push the tags `pnpm run release` creates locally: the workflow creates them on `trunk` in step 5, along with the GitHub releases, and a squash merge would leave hand-pushed tags on a commit outside `trunk`.

4. On npmjs.com, add the trusted publisher to each of the five packages (package Settings, Trusted Publisher, GitHub Actions: owner `thomasfosterau`, repository `effect-orm`, workflow `release.yml`, environment `npm`).
5. Merge the Version Packages PR. The workflow sees `0.1.0` already on npm, skips publishing, and tags the release.

From then on, release only through the workflow.

A package added later (such as `effect-orm-domain`) has no npm entry for a trusted publisher to bind to. Publish its first version by hand from the Version Packages branch, as in step 3 (`pnpm run release` skips the versions already on npm), then add its trusted publisher as in step 4 before merging that PR.
