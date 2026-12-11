import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // Each PGlite instance boots a WASM Postgres; with every package's files
    // running in parallel on a CI runner, a test's first instance can take
    // more than vitest's default 5 s to start.
    testTimeout: 15_000,
  },
});
