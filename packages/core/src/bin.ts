#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { command } from "./Cli.ts";
import { Command } from "effect/cli";

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

// The package's own version, from src/ in the workspace and lib/ when installed.
const main = Effect.fn("effect-orm.bin")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(new URL("../package.json", import.meta.url));
  const { version } = yield* Schema.decodeEffect(PackageJson)(yield* fs.readFileString(file));
  return yield* command.pipe(Command.run({ version }));
});

main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
