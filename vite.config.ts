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

      // ---- type-safety and hygiene rules ----------------------------------
      // These hold at `error` everywhere (#207). The only exceptions are the
      // scoped overrides below: files whose type-level code must stay `any`
      // (erased `AnyTable` / `AnyDatabase` builders, `as any` seams,
      // `Effect<infer A, any, any>` type-test helpers) keep the affected
      // rules off, with the reason on each entry. `lint-budget.json` is empty:
      // no ratcheted warnings remain.
      "typescript/no-explicit-any": "error",
      "typescript/no-unsafe-argument": "error",
      "typescript/no-unsafe-assignment": "error",
      "typescript/no-unsafe-call": "error",
      "typescript/no-unsafe-member-access": "error",
      "typescript/no-unsafe-return": "error",
      "typescript/no-unsafe-type-assertion": "error",
      // Don't apply its fix in bulk: some of the assertions it reports name a
      // public type (`binary("@>") as PostgresComparison`), and dropping them
      // changes the emitted declarations.
      "typescript/no-unnecessary-type-assertion": "error",
      "typescript/no-unnecessary-type-parameters": "error",
      "eslint/no-shadow": "error",
      "unicorn/consistent-function-scoping": "error",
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
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Cli.ts"],
        rules: {
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Client.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Column.ts"],
        rules: {
          "eslint/no-shadow": "off",
          "typescript/no-explicit-any": "off",
          "typescript/no-unnecessary-type-parameters": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Connection.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Constraint.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Database.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/DatabaseError.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Expr.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Functions.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Json.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unnecessary-type-parameters": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Migration.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/MigrationFiles.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Relation.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Repository.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Resolver.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/SchemaObject.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Snapshot.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Table.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/View.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/Window.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unnecessary-type-parameters": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/bin.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/defined.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/keys.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/compound.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/delete.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/insert.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/keys.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/merge.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/plan.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/returning.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/select.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/selection.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/state.ts"],
        rules: {
          "typescript/no-unsafe-assignment": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/stream.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/unbound.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unnecessary-type-assertion": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/update.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/core/src/internal/query/values.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/domain/src/VersionChain.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/domain/src/VersionTree.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/aggregate-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/cte-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/dialect-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-call": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/expression-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/from-schema-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/function-library-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/harness.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/join-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/json-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/search-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/source-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/client.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/errors.ts"],
        rules: {
          "typescript/no-unsafe-assignment": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/functions.ts"],
        rules: {
          "typescript/no-unsafe-assignment": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/migrations.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/pg-search.ts"],
        rules: {
          "typescript/no-unsafe-assignment": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/suites/transaction-options.ts"],
        rules: {
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/unbound-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/window-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/workerd.test.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/integration/test/write-types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-call": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Aggregate.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Cast.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Catalog.ts"],
        rules: {
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Channel.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Collation.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Column.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Composite.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Cursor.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/DrizzleKit.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Explain.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Extension.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Function.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/MaterializedView.ts"],
        rules: {
          "typescript/no-unsafe-return": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Operator.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/PgCron.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/PgDuckdb.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/PgHintPlan.ts"],
        rules: {
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/PgPartman.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/PgSqueeze.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Pgvector.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Pgvectorscale.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Plpgsql.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Policy.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Postgis.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Postgres.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Publication.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Range.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Roaringbitmap.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Role.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Search.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Table.ts"],
        rules: {
          "typescript/no-unnecessary-type-parameters": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Timescaledb.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Tin.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Trigger.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/pg/src/Type.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Column.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Extension.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Extensions.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Fts5.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Geopoly.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Json.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/MathFunctions.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Migrator.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Pragma.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Rtree.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Spellfix1.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Sqlean.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Sqlite.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/SqliteVec.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Table.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/Trigger.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/VirtualTable.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/src/internal/fn.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/test/loadable.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
        },
      },
      {
        // Type-level variance hole that must stay `any` (erased `AnyTable` /
        // `AnyDatabase` builders, `as any` seams, `Effect<infer A, any, any>`
        // type-test helpers): the findings here are deliberate, so these rules
        // stay off for this file. No inline disables.
        files: ["packages/sqlite/test/types.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "typescript/no-unsafe-call": "off",
        },
      },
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
