/**
 * `effect-orm check --base` as a user runs it: the command in a process of
 * its own, in a git workspace whose config imports the schema from another
 * package.
 */
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { it } from "@effect/vitest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";
import { resolveIn } from "@thomasfosterau/effect-orm/internal/base-config";

const packages = new URL("../../", import.meta.url).pathname;

/** The schema package's module, with the later parts of the chain in `chain`. */
const schema = (chain: string) => `
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column } from "@thomasfosterau/effect-orm-sqlite";
const id = Column.integer().primaryKey();
const users1 = Table.make("users", { id, name: Column.text(), code: Column.text() });
const users2 = Table.make("users", { id, name: Column.text() });
export const app = Database.make("app", { users: users1 })${chain};
`;

const config = `
import { defineConfig } from "@thomasfosterau/effect-orm/Cli";
import { Migrator } from "@thomasfosterau/effect-orm-sqlite";
import { app } from "@app/db";
export default defineConfig({ database: app, dialect: Migrator.dialect });
`;

const makeWorkspace = Effect.fn("workspace")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-orm-check-base-" });
  const run = Effect.fnUntraced(function* (command: string, ...args: ReadonlyArray<string>) {
    const child = ChildProcess.make(command, args, { cwd: `${dir}/web`, extendEnv: true });
    const output = yield* spawner.string(child, { includeStderr: true });

    return { output, code: yield* spawner.exitCode(child) };
  });
  const git = (...args: ReadonlyArray<string>) =>
    run("git", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args);

  yield* fs.makeDirectory(`${dir}/db`);
  yield* fs.makeDirectory(`${dir}/web/node_modules/@app`, { recursive: true });
  yield* fs.makeDirectory(`${dir}/node_modules/@thomasfosterau`, { recursive: true });
  const link = (name: string, to: string) =>
    fs.symlink(to, `${dir}/node_modules/@thomasfosterau/${name}`);
  yield* link("effect-orm", `${packages}core`);
  yield* link("effect-orm-sqlite", `${packages}sqlite`);
  yield* fs.symlink(`${dir}/db`, `${dir}/web/node_modules/@app/db`);
  const write = (file: string, text: string) => fs.writeFileString(`${dir}/${file}`, text);
  yield* write(".gitignore", "node_modules\n");
  yield* write("db/package.json", `{ "type": "module", "exports": "./index.ts" }`);
  yield* write("web/package.json", `{ "type": "module" }`);
  yield* write("db/index.ts", schema(""));

  return {
    run,
    git,
    write,
    commit: Effect.fnUntraced(function* () {
      yield* git("add", "-A", ":/");
      yield* git("commit", "--quiet", "-m", "schema");
    }),
    check: (base: string) =>
      run(
        "node",
        "--no-warnings",
        // The workspace's own source has syntax that needs more than stripping types.
        "--experimental-transform-types",
        `${packages}core/src/bin.ts`,
        "check",
        "--base",
        base,
      ),
  };
});

describe("effect-orm check --base", () => {
  it.each([
    [
      "a workspace package, to the base's source",
      "@app/db",
      "web/a.ts",
      "file:///tree/db/index.ts",
    ],
    ["an installed package", "effect", "web/a.ts", "file:///repo/node_modules/effect/index.js"],
    ["a file beside it", "./b.ts", "web/a.ts", "file:///tree/web/b.ts"],
    ["a builtin", "node:fs", "web/a.ts", "node:fs"],
  ])("a base's file imports %s", (_, specifier, file, expected) => {
    const resolve = (parent: string) => {
      if (specifier === "./b.ts") return { url: new URL(specifier, parent).href };
      // Packages are found from the working copy only.
      expect(parent.startsWith("file:///repo/") || specifier.startsWith("node:")).toBe(true);
      if (specifier === "@app/db") return { url: "file:///repo/db/index.ts" };
      if (specifier === "effect") return { url: "file:///repo/node_modules/effect/index.js" };
      return { url: specifier };
    };
    const from = `file:///tree/${file}`;
    expect(resolveIn("file:///tree/", "file:///repo/", specifier, from, resolve).url).toBe(
      expected,
    );
  });

  it("leaves the working copy's own imports alone", () => {
    const own = resolveIn(
      "file:///tree/",
      "file:///repo/",
      "@app/db",
      "file:///repo/web/a.ts",
      () => ({
        url: "file:///repo/db/index.ts",
      }),
    );
    expect(own.url).toBe("file:///repo/db/index.ts");
  });

  it.live(
    "compares the working copy with another commit's own source",
    () =>
      Effect.gen(function* () {
        const { check, commit, git, write } = yield* makeWorkspace();
        yield* git("init", "--quiet", "-b", "trunk", "..");
        yield* commit();
        yield* write("web/effect-orm.config.ts", config);
        const unconfigured = yield* check("trunk");
        expect(unconfigured.output).toContain("nothing to compare with");
        expect(unconfigured.code).toBe(0);
        yield* commit();

        yield* write("db/index.ts", schema(`.pipe(Database.add("slim", { users: users2 }))`));
        const undeclared = yield* check("trunk");
        expect(undeclared.output).toContain('version "slim" would drop column users.code');
        expect(undeclared.code).toBe(1);

        const declared = `.pipe(Database.add("slim", { users: users2 }, { drops: ["users.code"] }))`;
        yield* write("db/index.ts", schema(declared));
        const fine = yield* check("trunk");
        expect(fine.output).toContain("as the version says:\n  - drop column users.code");
        expect(fine.code).toBe(0);

        yield* commit();
        yield* write("db/index.ts", schema(""));
        const removed = yield* check("trunk");
        expect(removed.output).toContain('version "slim" is gone');
        expect(removed.code).toBe(1);

        const unknown = yield* check("origin/trunk");
        expect(unknown.output).toContain('There is no commit "origin/trunk"');
        expect(unknown.code).toBe(1);
        // The base's files went somewhere else: only the edit above shows.
        expect((yield* git("status", "--short")).output.trim()).toBe("M ../db/index.ts");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  );
});
