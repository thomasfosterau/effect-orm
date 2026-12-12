#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { command } from "./Cli.ts";
import { Command } from "effect/cli";

// The package's own version, from src/ in the workspace and lib/ when installed.
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { readonly version: string };

command.pipe(Command.run({ version }), Effect.provide(NodeServices.layer), NodeRuntime.runMain);
