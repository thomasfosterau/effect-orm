# Releasing

Six packages are published to npm, always at the same version:

| Package                                  | Directory              |
| ---------------------------------------- | ---------------------- |
| `@thomasfosterau/effect-orm`             | `packages/core`        |
| `@thomasfosterau/effect-orm-pg`          | `packages/pg`          |
| `@thomasfosterau/effect-orm-sqlite`      | `packages/sqlite`      |
| `@thomasfosterau/effect-orm-alchemy`     | `packages/alchemy`     |
| `@thomasfosterau/effect-orm-planetscale` | `packages/planetscale` |
| `@thomasfosterau/effect-orm-plv8`        | `packages/plv8`        |

`@thomasfosterau/effect-orm-integration` is test-only and stays private.

## Build

`pnpm run build` compiles each package's `src` to `lib` (JavaScript, declarations and maps) with `tsc -b tsconfig.build.json`. In the workspace, `exports` point at `src/*.ts`, so tests and type checks need no build; `publishConfig.exports` points the published package at `lib`. Each package ships `lib` and `src`, so declaration maps resolve to the source.

## Release

Run the **Release** workflow from `main` with a version (`0.1.0`, `0.2.0-rc.1`) and a dist-tag (`latest`, or `next` for a prerelease). It checks and tests, sets the version in every package without committing it, builds, packs (pnpm replaces `workspace:` and `catalog:` with real versions) and publishes each tarball with `npm publish`. It runs in the `npm` GitHub environment.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): npm exchanges the job's GitHub OIDC token for a short-lived publish token, so no npm token is stored in GitHub. Each package's trusted publisher names this repository, `release.yml` and the `npm` environment.

## First release

npm can only add a trusted publisher to a package that already exists, so the first version of each package is published by hand, logged in as the owner:

```sh
pnpm install
pnpm run build
pnpm -r --filter ./packages/core --filter ./packages/pg --filter ./packages/sqlite --filter ./packages/alchemy --filter ./packages/planetscale --filter ./packages/plv8 \
  exec npm version 0.1.0 --no-git-tag-version
pnpm -r --filter ./packages/core --filter ./packages/pg --filter ./packages/sqlite --filter ./packages/alchemy --filter ./packages/planetscale --filter ./packages/plv8 \
  pack --pack-destination /tmp/effect-orm-packs
for tarball in /tmp/effect-orm-packs/*.tgz; do npm publish "$tarball" --access public; done
git checkout -- packages/*/package.json
```

Then add the trusted publishers, and from then on release only through the workflow.
