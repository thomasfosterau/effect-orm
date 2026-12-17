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
