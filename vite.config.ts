import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*.{js,ts,json,md,yml,yaml}": "vp check --fix",
  },
  lint: {
    // Listing `plugins` replaces oxlint's default set, so the defaults
    // (eslint, typescript, unicorn, oxc) are named too.
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "vitest"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
    },
    rules: {
      // `_tag` is the discriminant of every Effect tagged union and error;
      // `this.from_` and the like are fields named after the method they back.
      "eslint/no-underscore-dangle": ["error", { allow: ["_tag"], allowAfterThis: true }],
      // Every sort and reverse here runs on a fresh copy (`[...xs]`, `map`,
      // `Object.keys`). `toSorted` / `toReversed` need lib ES2023, and the
      // packages compile against ES2022.
      "unicorn/no-array-sort": "off",
      "unicorn/no-array-reverse": "off",
      // Each spread builds the element's own object or array; the rewrite it
      // asks for (`Object.assign` onto the element) would mutate shared values.
      "oxc/no-map-spread": "off",
      // `return yield* ...` ends an `Effect.gen` early (the Effect idiom), and
      // an exhaustive `switch` needs no trailing return: the rule reads both
      // as inconsistent returns.
      "typescript/consistent-return": "off",
      // Numbers spliced into SQL text go through `Number(...)` even when typed
      // as numbers, so a JavaScript caller's string can't reach the SQL; rows
      // from raw SQL are converted for the same reason. The conversions are
      // the guard, not noise.
      "typescript/no-unnecessary-type-conversion": "off",
      // Explicit default type arguments are deliberate on the public surface:
      // `Redacted.Redacted<string>` says what the secret holds, in the hover
      // and in the emitted declarations alike.
      "typescript/no-unnecessary-type-arguments": "off",

      // ---- ratcheted warnings ---------------------------------------------
      // These fire too often today to fix in one change. They warn, and
      // `scripts/lint-budget.ts` (run by `ci:check`) fails when any of them
      // fires more often than `lint-budget.json` allows, or less often
      // without the budget being lowered, so the counts only go down.
      // alchemy and planetscale hold the type-safety rules at `error` (the
      // overrides below).
      "typescript/no-explicit-any": "warn",
      "typescript/no-unsafe-argument": "warn",
      "typescript/no-unsafe-assignment": "warn",
      "typescript/no-unsafe-call": "warn",
      "typescript/no-unsafe-member-access": "warn",
      "typescript/no-unsafe-return": "warn",
      "typescript/no-unsafe-type-assertion": "warn",
      // Don't apply its fix in bulk: some of the assertions it reports name a
      // public type (`binary("@>") as PostgresComparison`), and dropping them
      // changes the emitted declarations.
      "typescript/no-unnecessary-type-assertion": "warn",
      "typescript/no-unnecessary-type-parameters": "warn",
      "eslint/no-shadow": "warn",
      "unicorn/consistent-function-scoping": "warn",
      // `@effect/vitest`'s test functions are test blocks too.
      "vitest/no-standalone-expect": [
        "error",
        {
          additionalTestBlockFunctions: [
            "it.effect",
            "it.effect.each",
            "it.effect.only",
            "it.effect.skip",
            "it.effect.skipIf",
            "it.live",
            "it.live.each",
            "it.live.skipIf",
            "it.layer",
            "it.prop",
            "it.effect.prop",
          ],
        },
      ],
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        // Type tests touch a property with `void x.prop` so that a
        // `@ts-expect-error` above it has an expression to check.
        files: ["packages/*/test/**/*.ts"],
        rules: {
          "typescript/no-meaningless-void-operator": "off",
          // A leading `_` marks a binding kept only for a compile-time check
          // (`@ts-expect-error` above it), the convention no-unused-vars honours.
          "eslint/no-underscore-dangle": "off",
        },
      },
      {
        // The integration suites are written once and run on every dialect:
        // `harness.ts` wraps `it` under each harness's name, and a suite
        // branches on the dialect for what only one of them has.
        files: ["packages/integration/test/**/*.ts"],
        rules: {
          "vitest/valid-title": "off",
          "vitest/no-conditional-tests": "off",
        },
      },
      {
        // These tests assert at compile time (`@ts-expect-error`,
        // `expectTypeOf`), so a body may hold no runtime `expect`; `harness.ts`
        // wraps `it` for tests that do.
        files: [
          "packages/*/test/**/*types.test.ts",
          "packages/integration/test/harness.ts",
          "packages/pg/test/requirements.test.ts",
          "packages/sqlite/test/extensions.test.ts",
        ],
        rules: { "vitest/expect-expect": "off" },
      },
      {
        // PL/pgSQL statements named after JavaScript reserved words
        // (`return_`, exported as `return`).
        files: ["packages/pg/src/Plpgsql.ts"],
        rules: { "eslint/no-underscore-dangle": "off" },
      },
      {
        files: ["packages/alchemy/src/**/*.ts", "packages/planetscale/src/**/*.ts"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unsafe-argument": "error",
          "typescript/no-unsafe-assignment": "error",
          "typescript/no-unsafe-call": "error",
          "typescript/no-unsafe-member-access": "error",
          "typescript/no-unsafe-return": "error",
          "typescript/no-unsafe-type-assertion": "error",
        },
      },
      {
        // planetscale's src is clean for the remaining ratcheted rules too.
        files: ["packages/planetscale/src/**/*.ts"],
        rules: {
          "eslint/no-shadow": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-type-parameters": "error",
          "unicorn/consistent-function-scoping": "error",
        },
      },
    ],
  },
  run: {
    tasks: {
      // Everything CI runs that needs no database server, in CI's order,
      // stopping at the first failure. The CI jobs run its two halves.
      ci: {
        command: ["vp run ci:check", "vp run ci:test"],
        cache: false,
      },
      "ci:check": {
        command: [
          "vp check",
          // Lint warnings may only go down (lint-budget.json).
          "node scripts/lint-budget.ts",
          "vp run build",
          // A 200-table, 150-view schema must stay within budget.json.
          "node packages/integration/bench/types/run.ts",
          "vp pm audit --level high",
        ],
        cache: false,
      },
      "ci:test": {
        command: "vp test run --coverage",
        cache: false,
      },
      // The files that talk to a real server; needs POSTGRES_URL.
      "ci:postgres": {
        command:
          "vp test run packages/integration/test/postgres.test.ts packages/planetscale/test/roles-postgres.test.ts",
        cache: false,
      },
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // Each PGlite instance boots a WASM Postgres; with every package's files
    // running in parallel on a CI runner, a test's first instance can take
    // more than vitest's default 5 s to start.
    testTimeout: 15_000,
    // `vp test --coverage` (CI runs it in the "Tests" job).
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      reporter: ["text-summary", "html", "lcov", "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
