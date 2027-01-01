import { recommended } from "@effect/tsgo/oxlint-presets";
import effect from "@enfect/oxlint";
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*.{js,ts,json,md,yml,yaml}": "vp check --fix",
  },
  lint: {
    // The Effect presets: the language service's diagnostics as lint rules,
    // and @enfect/oxlint's Effect idioms.
    extends: [recommended, effect.configs.recommended],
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
      // ---- Effect presets: rules that can't apply here ----------------------
      // `Expr.make`, `Extension.make`, `SchemaObject.make` and the rest are
      // plain constructors of schema objects and expressions, not services;
      // the rule matches the `make` name alone.
      "effect/no-service-constructor-imports": "off",
      // Fires on every `as`. Casts are held by `no-unsafe-type-assertion` and
      // `require-safety-comment-for-type-assertion`.
      "effect/casting-awareness": "off",
      // `typescript/no-explicit-any` holds `any` at error, with its scoped
      // exceptions for the type-level seams below; this duplicate would
      // need the same exceptions twice.
      "effect/avoid-any": "off",
      // Every class it reports is a `Schema.TaggedError`, whose literal `_tag`
      // already keeps two errors apart; a brand would add a phantom member to
      // the published declarations.
      "effecttsgo/schema-class-missing-brand": "off",
      // Every `{}` here is type-level: the identity of an intersection, the
      // `{} extends Pick<T, K>` optional-key test, `string & {}` for
      // autocomplete, and empty defaults for record generics. The
      // replacements trip `no-generated-empty-object-type` (which errors on
      // `Record<never, never>`) or `no-redundant-type-constituents`
      // (`& unknown`), or change what the conditional types infer.
      "effect/avoid-object-type": "off",
      // ---- Effect presets: ratcheted ----------------------------------------
      // A rule adopted with findings is held here at `warn`, capped by
      // lint-budget.json so its count only goes down, and moves back to
      // `error` (drop its line) once the count reaches zero. None is now.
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
      // These use the library's own `Predicate` type (from `Expr`), so
      // `effect/Predicate` can't take that name there.
      {
        files: [
          "packages/core/src/Expr.ts",
          "packages/core/src/TableIndex.ts",
          "packages/core/src/Json.ts",
          "packages/core/src/Relation.ts",
          "packages/sqlite/src/Fts5.ts",
          "packages/sqlite/src/SqliteVec.ts",
          "packages/core/src/internal/query/insert.ts",
          "packages/core/src/internal/keys.ts",
        ],
        rules: { "effect/prefer-namespace-imports": "off" },
      },
      // Alchemy's convention is a `providers()` function per package
      // (`Layer.mergeAll(EffectOrm.providers(), Neon.providers())`); making these
      // values would break every stack that calls them.
      {
        files: ["packages/alchemy/src/Providers.ts", "packages/alchemy/src/Schema.ts"],
        rules: {
          "effecttsgo/lazy-effect": "off",
        },
      },
      // The one place untyped dictionaries are named: a driver's row and an
      // object from outside are keyed by strings whose values no schema has
      // read yet, and `AnyFields` constrains type parameters that take any
      // selection (`unknown` values would make them reject typed ones).
      // Every other file uses these names.
      {
        files: ["packages/core/src/internal/row.ts"],
        rules: {
          "effect/no-unsafe-dictionary-type": "off",
          "typescript/no-explicit-any": "off",
        },
      },
      // The one place SQL's and JSON's own `null` is named: a driver returns
      // NULL as `null`, a nullable codec encodes `none` to it, and JSON has a
      // null of its own. Every other file uses these names and decodes to
      // `Option` at once.
      {
        files: ["packages/core/src/internal/wire.ts"],
        rules: {
          "effect/prefer-option-over-null": "off",
        },
      },
      // `MaybeSelection` in selection.ts is a type parameter's bound, whose `undefined`
      // marks `select()` with no selection; no value at run time has its type. It lives
      // beside `Selection` because a module of its own raises the type budget.
      {
        files: ["packages/core/src/internal/query/selection.ts"],
        rules: {
          "effect/prefer-option-over-null": "off",
        },
      },
      // `definedKeys` is the exactOptionalPropertyTypes edge: its input type takes
      // `undefined` for an optional key, so that callers holding one can pass it,
      // and drops those keys at run time. `Omittable` is the same edge for a list of
      // arguments: `and(a, q ? b : undefined)`.
      {
        files: ["packages/core/src/internal/defined.ts"],
        rules: {
          "effect/prefer-option-over-null": "off",
        },
      },
      // A `ts-expect-error` directive is the assertion a type test makes, and `void x.prop`
      // under it the expression it checks.
      {
        files: ["packages/*/test/**/*.ts"],
        rules: {
          "effect/avoid-ts-ignore": "off",
          "typescript/no-meaningless-void-operator": "off",
        },
      },
      // Each test is an entry point that provides its own layers, the case the
      // rule itself exempts. `POSTGRES_URL` picks which suites run before any
      // runtime exists to read `Config` from, and fixtures build fixed dates
      // and unique names outside any Effect runtime.
      {
        files: ["packages/*/test/**/*.ts"],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
          "effect/avoid-process-env": "off",
          "effect/use-clock-service": "off",
          "effect/use-random-service": "off",
        },
      },
      // Type tests build queries only to type-check them: each statement drops
      // its query, and no Effect runs or asserts at run time.
      {
        files: [
          "packages/*/test/**/*types.test.ts",
          "packages/integration/test/suites/relations.ts",
          "packages/pg/test/arrays.test.ts",
          "packages/pg/test/generated.test.ts",
          "packages/pg/test/indexes.test.ts",
        ],
        rules: {
          "effecttsgo/floating-effect": "off",
          "vitest/expect-expect": "off",
          "effect/effect-run-in-body": "off",
        },
      },
      // Plain Node tooling outside any Effect runtime: the config, the release
      // and coverage scripts and the type-budget runner.
      {
        files: [
          "vite.config.ts",
          "scripts/**",
          "packages/integration/bench/**",
          // Bundles the package roots and runs them in the workerd binary.
          "packages/integration/test/workerd.test.ts",
        ],
        rules: {
          "effect/avoid-node-imports": "off",
          "effect/avoid-sync-fs": "off",
          "effect/avoid-process-env": "off",
          "effect/use-filesystem-service": "off",
          "effect/use-path-service": "off",
          "effect/use-console-service": "off",
          "effect/use-command-executor-service": "off",
          "effect/use-temp-file-scoped": "off",
          "effect/no-unknown-returns": "off",
          "effect/avoid-direct-json": "off",
          "effect/avoid-untagged-errors": "off",
          "effect/avoid-try-catch": "off",
          "effect/imperative-loops": "off",
          "effect/no-length-comparison": "off",
          "effect/avoid-native-object-helpers": "off",
          "effect/prefer-array-match": "off",
          "effect/no-runtime-typeof": "off",
          "effect/effect-run-in-body": "off",
        },
      },
      // Decoders of Postgres's text and binary formats (ranges, intervals,
      // composite records, roaring bitmaps) walk their input with an index.
      {
        files: [
          "packages/pg/src/Composite.ts",
          "packages/pg/src/Interval.ts",
          "packages/pg/src/Range.ts",
          "packages/pg/src/Roaringbitmap.ts",
        ],
        rules: { "effect/imperative-loops": "off" },
      },
      // Entry points that provide the layers they run on: the CLI provides the
      // config's connection to each command, and the examples are programs.
      {
        files: ["packages/core/src/Cli.ts", "packages/*/examples/**"],
        rules: { "effecttsgo/strict-effect-provide": "off" },
      },
      // Schemas of catalog rows and vendor payloads keep the names Postgres,
      // pg_cron, wal2json and PlanetScale give their boolean fields.
      {
        files: [
          "packages/pg/src/Geometric.ts",
          "packages/pg/src/PgCron.ts",
          "packages/pg/src/Wal2json.ts",
          "packages/planetscale/src/Api.ts",
          "packages/planetscale/src/ClusterExtensions.ts",
        ],
        rules: { "effect/require-is-prefix-for-boolean-schema-field": "off" },
      },
      // A service token's id is not a secret: PlanetScale lists it beside the
      // token's name.
      {
        files: ["packages/planetscale/src/Api.ts"],
        rules: { "effect/prefer-redacted-config": "off" },
      },
      // `SearchOrder` and `CyclePath` name Postgres records the library never
      // decodes: a query sorts by them or hands them back to SQL.
      {
        files: ["packages/core/src/internal/query/values.ts"],
        rules: { "effect/no-unknown-type-aliases": "off" },
      },
      // The float round-trip property draws from every number, NaN and the
      // infinities included, on purpose.
      {
        files: ["packages/integration/test/suites/properties.ts"],
        rules: { "effecttsgo/schema-number": "off" },
      },
      // The compiler's AST walkers dispatch on a node's `_tag` once per node of
      // every query they build or render. Measured on Node 24, a `switch`
      // costs 3.4 ns a call and `Match.type` 26 ns.
      {
        files: [
          "packages/core/src/Expr.ts",
          "packages/core/src/Dialect.ts",
          "packages/core/src/Relation.ts",
          "packages/core/src/internal/query/state.ts",
        ],
        rules: {
          "effect/avoid-direct-tag-checks": "off",
          "effect/prefer-match-over-switch": "off",
          // Rendering a literal switches on its JavaScript type, per value.
          "effect/no-runtime-typeof": "off",
        },
      },
      // Functions over values of any type, whose honest return type is
      // `unknown`: drivers' parameter binders, column defaults, key and JSON
      // normalisers, test helpers that strip classes, the bound on
      // mapConstraint's handlers, the copy of a callable schema object, a
      // dynamically required module, an overload's implementation signature
      // and a JSON column's encoded side.
      {
        files: [
          "packages/core/src/Dialect.ts",
          "packages/core/src/Column.ts",
          "packages/core/src/Resolver.ts",
          "packages/core/src/Relation.ts",
          "packages/core/src/Snapshot.ts",
          "packages/core/src/DatabaseError.ts",
          "packages/core/src/SchemaObject.ts",
          "packages/pg/src/Column.ts",
          "packages/pg/src/Composite.ts",
          "packages/sqlite/src/SqliteVec.ts",
          "packages/*/test/plain.ts",
          "packages/core/src/internal/json.ts",
          "packages/integration/test/suites/properties.ts",
        ],
        rules: { "effect/no-unknown-returns": "off" },
      },
      // Functions over values of any type, whose honest parameter type is
      // `unknown`: the query builders' bound values and operands (typed at
      // the public builders, encoded by the column's codec), literals and JSON
      // rendered for a dialect, `Equal` comparisons and key normalisers,
      // repository ids typed by the table at the public interface, parsers
      // of driver and catalog output, and test helpers that strip classes.
      {
        files: [
          "packages/*/test/plain.ts",
          "packages/alchemy/test/schema.test.ts",
          "packages/core/src/Connection.ts",
          "packages/core/src/Database.ts",
          "packages/core/src/DatabaseError.ts",
          "packages/core/src/Dialect.ts",
          "packages/core/src/Expr.ts",
          "packages/core/src/Functions.ts",
          "packages/core/src/Json.ts",
          "packages/core/src/Migration.ts",
          "packages/core/src/Relation.ts",
          "packages/core/src/Repository.ts",
          "packages/core/src/Resolver.ts",
          "packages/core/src/Snapshot.ts",
          "packages/core/src/internal/json.ts",
          "packages/core/src/internal/keys.ts",
          "packages/integration/test/harness.ts",
          "packages/integration/test/suites/properties.ts",
          "packages/model/src/Page.ts",
          "packages/pg/src/Catalog.ts",
          "packages/pg/src/Column.ts",
          "packages/pg/src/Composite.ts",
          "packages/pg/src/DrizzleKit.ts",
          "packages/pg/src/Explain.ts",
          "packages/pg/src/Json.ts",
          "packages/pg/src/Operator.ts",
          "packages/pg/src/Pgvector.ts",
          "packages/pg/src/Plpgsql.ts",
          "packages/pg/src/Postgres.ts",
          "packages/pg/src/Range.ts",
          "packages/pg/src/Table.ts",
          "packages/pg/test/explain.test.ts",
          "packages/planetscale/test/fake.ts",
          "packages/sqlite/src/Sqlite.ts",
          "packages/sqlite/test/portable-columns.test.ts",
        ],
        rules: { "effect/no-unknown-parameters": "off" },
      },
      // Effects over erased types, whose error and requirement channels hold
      // `any` or `unknown` by design: a version chain over any declared
      // client, layers and connections a caller supplies (Client.Service, the
      // CLI's config), migration steps with their caller's errors, and type
      // tests of what those accept.
      {
        files: [
          "packages/core/src/Cli.ts",
          "packages/core/src/Client.ts",
          "packages/core/src/Migration.ts",
          "packages/domain/src/VersionChain.ts",
          "packages/integration/test/suites/transaction-options.ts",
          "packages/integration/test/types.test.ts",
        ],
        rules: { "effecttsgo/any-unknown-in-error-context": "off" },
      },
      // Metadata carried in a type alone (an annotated schema, the columns,
      // checks and trees derived from it, a page's key): the runtime value is
      // the same whatever the type says, so each needs an assertion, with its
      // reason beside it.
      {
        files: [
          "packages/model/src/Annotation.ts",
          "packages/model/src/Derive.ts",
          "packages/model/src/Page.ts",
          "packages/model/src/Sort.ts",
          "packages/domain/src/ModelTree.ts",
        ],
        rules: {
          "effect/no-chained-type-assertions": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // `dbTableFor<Meta>()` takes its type by hand, so the next call infers the rest.
      {
        files: ["packages/model/src/Annotation.ts"],
        rules: { "typescript/no-unnecessary-type-parameters": "off" },
      },
      // The annotations are for models that run without the ORM, in a browser
      // say, so the module that declares them may not load any of it.
      {
        files: ["packages/model/src/Annotation.ts", "packages/model/src/internal/*.ts"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [{ group: ["@thomasfosterau/*", "../*"], message: "Import only effect." }],
            },
          ],
        },
      },
      // A Geopoly table's polygon is its `_shape` column, which SQLite names.
      {
        files: ["packages/sqlite/src/Geopoly.ts", "packages/sqlite/test/extensions.test.ts"],
        rules: { "effect/no-shape-in-symbol-names": "off" },
      },
      // SQL floats hold `NaN` and `±Infinity`: the codec for float columns must accept them.
      {
        files: ["packages/core/src/internal/float.ts"],
        rules: { "effecttsgo/schema-number": "off" },
      },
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
        // The dialect mark on a codec exists only in its type, so nothing can check it.
        files: ["packages/pg/src/internal/custom.ts", "packages/sqlite/src/internal/custom.ts"],
        rules: { "typescript/no-unsafe-type-assertion": "off" },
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
        // `ts-expect-error` directive above it has an expression to check.
        files: ["packages/*/test/**/*.ts"],
        rules: {
          "typescript/no-meaningless-void-operator": "off",
          // A leading `_` marks a binding kept only for a compile-time check
          // (a `ts-expect-error` directive above it), the convention no-unused-vars honours.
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
        // These tests assert at compile time (`ts-expect-error` directives,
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
          // A module in an import cycle can load or fail depending on what is imported first.
          "vp exec fallow architecture --only-rules cycles",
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
      // The suites with coverage, for the map fallow reads.
      "test:coverage": {
        command: "vp test run --coverage",
        cache: false,
      },
      // The change-set audit the pre-commit hook runs: fails only on findings
      // the change introduces against origin/trunk.
      "fallow:audit": {
        command: "vp exec fallow audit --base origin/trunk --quiet",
        dependsOn: ["test:coverage"],
        cache: false,
      },
      // alchemy.run.ts, the repository's GitHub settings. Owner-run: it needs
      // an admin GitHub token and the state store's Cloudflare credentials.
      "github:plan": { command: "alchemy plan alchemy.run.ts --stage github", cache: false },
      "github:deploy": { command: "alchemy deploy alchemy.run.ts --stage github", cache: false },
      // The whole tree: dead code, duplication and complexity.
      fallow: {
        command: "vp exec fallow --summary",
        cache: false,
      },
      // The files that talk to a real server; needs POSTGRES_URL.
      "ci:postgres": {
        command:
          "vp test run packages/integration/test/postgres.test.ts packages/domain/test/instance-repository.test.ts packages/planetscale/test/roles-postgres.test.ts",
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
      // `json` writes coverage/coverage-final.json, which `fallow audit` reads.
      reporter: ["text-summary", "html", "lcov", "json-summary", "json"],
      reportsDirectory: "coverage",
    },
  },
});
