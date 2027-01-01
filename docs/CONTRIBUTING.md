# Contributing

A pnpm workspace: seven published packages (`packages/core`, `sqlite`, `pg`, `alchemy`, `planetscale`, `model`, `domain`) and the private `packages/integration` suite. The README's [Layout](../README.md#layout) section maps them.

## Workflow

The main branch is `trunk`. Branch off `trunk`, open a pull request into `trunk`, and squash-merge with a conventional prefix (`feat:`, `fix:`, `docs:`, `chore:`).

- **Open a draft PR early**, so others can see the work is taken.
- **Rebase, don't merge.** Rebase onto `origin/trunk`; never merge `trunk` into your branch.
- **File issues** for bugs or improvements outside your change rather than fixing them in passing or leaving a TODO. Keep issue bodies evergreen: edit the context, findings and chosen solution in place.
- **Dependabot** keeps dependencies current; update one by hand only when your work needs it or Dependabot can't (see [Dependencies](#dependencies)).

## Toolchain

[Vite+](https://viteplus.dev) (`vp`) manages Node and pnpm; use it rather than calling them directly (`vp exec <bin>`, not `npx`). `vp install` installs dependencies and the git hooks; the pre-commit hook ([.vite-hooks/pre-commit](../.vite-hooks/pre-commit)) runs `vp staged` (format and lint the staged files), then `vp run fallow:audit`.

| Command                                        | What it does                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `vp run ci`                                    | Everything CI runs that needs no database server: `ci:check`, then `ci:test`                                                  |
| `vp run ci:check`                              | `vp check`, the lint budget, the import cycle check, the build, the type budget and the audit, as CI's check job runs them    |
| `vp run ci:test`                               | `vp test run --coverage`, as CI's SQLite and PGlite job runs it                                                               |
| `vp run ci:postgres`                           | The real-server files, as CI's Postgres jobs run them; needs `POSTGRES_URL`                                                   |
| `vp check`                                     | Format and type-aware lint, with the type check (`lint.options.typeCheck`)                                                    |
| `vp test`                                      | Unit, SQLite and PGlite suites; the real-Postgres files skip without `POSTGRES_URL`                                           |
| `vp test --coverage`                           | The same, with coverage in `coverage/`                                                                                        |
| `vp run build`                                 | `tsc -b tsconfig.build.json`: each library package's `lib/`                                                                   |
| `node scripts/lint-budget.ts [--update]`       | The lint warnings per rule against `lint-budget.json`; `--update` lowers it                                                   |
| `vp run fallow` / `vp run fallow:audit`        | Fallow: dead code, boundaries, duplication and complexity; the audit (the pre-commit hook) fails only on what the change adds |
| `node packages/integration/bench/types/run.ts` | The type-instantiation budget for a 200-table, 150-view schema (`budget.json`)                                                |
| `vp pm audit --level high`                     | Known high-severity advisories (network)                                                                                      |

[Fallow](https://docs.fallow.tools) checks dead code, the package boundaries (`.fallowrc.json`: core imports no other package), complexity and duplication. Its findings are guidance, not dogma. `vp run fallow:audit` runs the suites for the coverage map first, then fails only on findings the change introduces against `origin/trunk`. Before deleting "unused" code, trace it: `vp exec fallow dead-code --trace <file>:<export>`.

## Coding guidelines

- **Effect.** Use Effect (v4) idioms throughout, and prefer Effect's own modules (`Option`, `Array`, `Match`, `Schema`, `effect/sql`, …) to hand-rolled equivalents; convert existing code where practical. Exceptions: non-Effect APIs at the boundary (adapt them at the edge) and hot paths where measurement shows plain code is needed. Read the installed package rather than guessing an API (`node_modules/effect/`).
- **Types are API.** A change that widens an inferred row type, or blows the type budget, is a regression even when tests pass; the `*-types.test.ts` suites and the budget pin it.
- **No side effects at import.** The packages declare `sideEffects: false` (core excepts its bin), so bundlers drop modules nobody uses, which keeps Worker startup fast. A module must not register or patch anything when it is imported.
- **Lint** findings are fixed in code. A rule is relaxed only in `vite.config.ts`, scoped and with its reason. The lint extends the Effect presets (`@effect/tsgo`'s language-service rules and `@enfect/oxlint`'s idioms). Their rules that still have findings sit at `warn` as a ratchet: `lint-budget.json` caps each one's count, a change may not add to it, and a change that removes findings lowers it with `node scripts/lint-budget.ts --update`. A rule whose count reaches zero goes back to `error`.
- **Comments.** A file-level comment only when it gives real context, in under 50 words. Doc comments where they help someone reading IntelliSense, adding to the signature rather than restating it. Inline comments only for what the code can't say. Don't reference issues, PRs or CI runs in comments.
- **Tests** follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): they check logic (edge cases, regressions, complex behaviour), never what the type system or a lint enforces. Behaviour that differs by database goes in the integration suite, which runs on SQLite, PGlite and real Postgres. Run Effects with `it.effect` or `it.live` from `@effect/vitest`, not plain `it` with `Effect.runPromise`: `it.effect` provides `TestClock`, while `it.live` is for tests that need real time or connections. Provide scoped resources with layers so each test cleans them up.

## Before pushing

Run `vp run ci`, and with a Postgres server `POSTGRES_URL=postgres://… vp run ci:postgres`. Say in the PR body which gates couldn't run (the real-Postgres files need `POSTGRES_URL`; the audit needs the network).

CI ([ci.yml](../.github/workflows/ci.yml)) runs `ci:check` and `ci:test` as two jobs, and `ci:postgres` on Postgres 14 and 17 (pgvector images) and on PostGIS 17, where `REQUIRE_POSTGIS=1` makes the PostGIS suite fail instead of skip. Each PGlite instance boots a WASM Postgres, so the suites are slow with every package in parallel; `vite.config.ts` gives tests 15 s for that. Workflows pin each action to a full commit SHA with its version in a comment (`uses: actions/checkout@<sha> # v7.0.1`); Dependabot updates both. `uvx zizmor --offline .github` audits the workflows.

## Changesets

Every change to a published package's behaviour, or to a doc comment that reaches its `.d.ts`, needs a changeset (`pnpm changeset`). Docs-, CI- and tooling-only changes need none. All seven packages version together (one `fixed` group). Never version or publish by hand: the Release workflow opens the Version Packages PR and publishes once the owner merges it ([releasing.md](releasing.md)).

## Dependencies

Dependabot ([dependabot.yml](../.github/dependabot.yml)) opens every update weekly, on Wednesday morning Melbourne time: the named runtime sets (`effect`, `alchemy`) each in one PR, and every other development dependency in the single `toolchain` group. Security updates skip the schedule and open as soon as an advisory lands, one PR each. Vite+ selects Node.js from `.node-version` and pnpm from `packageManager`; pnpm's own switching is off (`runtimeOnFail` / `pmOnFail`).

Every external version lives in the `pnpm-workspace.yaml` catalog (`catalogMode: strict`); after editing it, run `vp install` and commit `pnpm-lock.yaml`. New releases wait a day before they install (`minimumReleaseAge`), matching Dependabot's cooldown. Moves Dependabot can't make go in a PR from a new branch started from its PR's head (never push to a `dependabot/*` branch, which stops it rebasing):

- `@vitest/coverage-v8` equals the Vitest that `vite-plus` bundles, and moves with it.
- `@electric-sql/pglite` and `@electric-sql/pglite-postgis` move together (postgis pins pglite exactly).
- A TypeScript bump re-baselines the type budget (`packages/integration/bench/types/budget.json`).
