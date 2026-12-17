import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*.{js,ts,json,md,yml,yaml}": "vp check --fix",
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        // Type tests touch a property with `void x.prop` so that a
        // `@ts-expect-error` above it has an expression to check.
        files: ["packages/*/test/**/*.ts"],
        rules: { "typescript/no-meaningless-void-operator": "off" },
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
