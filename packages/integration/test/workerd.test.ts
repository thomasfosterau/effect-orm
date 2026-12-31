/**
 * The package roots load on Cloudflare Workers without `nodejs_compat`: each
 * is bundled with every static Node built-in import refused, and the bundle
 * runs in workerd.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build, type Rolldown } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";
import workerd from "workerd";

const builtins = new Set(
  builtinModules.flatMap((builtinModule) => [builtinModule, `node:${builtinModule}`]),
);

const entry = fileURLToPath(new URL("workerd/worker.ts", import.meta.url));

/** Bundle the worker for workerd, failing on a static import of a Node built-in. */
const bundle = async (): Promise<string> => {
  const refused: Array<string> = [];
  const output = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["workerd", "worker", "import", "default"] },
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["es"], fileName: "worker" },
      rollupOptions: { output: { codeSplitting: false } },
    },
    plugins: [
      {
        name: "refuse-node-builtins",
        enforce: "pre",
        resolveId(id, importer, options) {
          // SAFETY: rolldown passes `resolveId` an options object; reading an absent `kind` is
          // `undefined`.
          const kind = (options as { readonly kind?: string }).kind;
          if (builtins.has(id) && kind !== "dynamic-import") {
            refused.push(`${id} (from ${importer ?? "?"})`);
            return { id, external: true };
          }
          return null;
        },
      },
    ],
  });
  expect(refused).toEqual([]);
  // SAFETY: `generate` returns one output or an array of them.
  const outputs = (Array.isArray(output) ? output : [output]) as Array<Rolldown.RolldownOutput>;
  const chunk = outputs[0]?.output.find((options) => options.type === "chunk");
  // SAFETY: the bundle has an entry chunk, so `find` finds one.
  return (chunk as Rolldown.OutputChunk).code;
};

describe("Workers", () => {
  it(
    "loads the package roots in workerd without Node built-ins",
    { timeout: 120_000 },
    async () => {
      const code = await bundle();
      const dir = await mkdtemp(join(tmpdir(), "effect-orm-workerd-"));
      try {
        await writeFile(join(dir, "worker.js"), code);
        await writeFile(
          join(dir, "config.capnp"),
          `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    modules = [(name = "worker.js", esModule = embed "worker.js")],
    compatibilityDate = "2026-01-01",
  ))],
);`,
        );
        await expect(
          promisify(execFile)(workerd, ["test", join(dir, "config.capnp")]),
        ).resolves.toBeDefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
