import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { run } from "@thomasfosterau/effect-orm/Cli";

const config = new URL("./fixtures/effect-orm.config.ts", import.meta.url).pathname;

const cli = (...args: Array<string>) =>
  run([...args, "--config", config]).pipe(Effect.provide(NodeServices.layer));

describe("effect-orm command", () => {
  it.live(
    "generates, checks, applies and verifies through the config",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-orm-cli-" });
        // The config reads these once, when it is first imported.
        process.env.EFFECT_ORM_TEST_OUT = `${dir}/migrations`;
        process.env.EFFECT_ORM_TEST_DB = `${dir}/db`;

        const unmigrated = yield* Effect.flip(cli("check"));
        expect(unmigrated._tag).toBe("UserError");
        expect(unmigrated.message).toContain("the declaration has changes without a migration");
        const unknown = yield* Effect.flip(cli("check", "--database", "other"));
        expect(unknown.message).toContain(`declares no database named "other"`);

        yield* cli("generate", "--name", "first tables");
        expect(yield* fs.readDirectory(`${dir}/migrations`)).toEqual([
          expect.stringMatching(/^\d{14}_\w+_first_tables$/),
        ]);
        yield* cli("check");
        yield* cli("generate", "--custom", "seed");
        expect(yield* fs.readDirectory(`${dir}/migrations`)).toHaveLength(2);
        yield* cli("check");
        // The folder is already effect-orm's: there is no drizzle-kit snapshot to take over.
        yield* cli("baseline");

        const unconnected = yield* Effect.flip(cli("verify"));
        expect(unconnected.message).toContain("table users: declared, but not in the database");
        yield* cli("apply");
        yield* cli("verify");
        yield* cli("plan");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Nine commands, each loading the config and its database: about 3.5 s on CI, too close to the 5 s default.
    30_000,
  );
});
