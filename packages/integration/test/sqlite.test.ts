/**
 * The shared suites, plus the SQLite-only suite, against node:sqlite in memory.
 */
import { describe } from "vite-plus/test";
import { sqlite as h } from "./harness.ts";
import { suites } from "./suites/index.ts";
import { sqliteJson } from "./suites/json-dialects.ts";
import { sqliteOnly } from "./suites/sqlite.ts";

describe(h.name, () => {
  for (const suite of suites) suite(h);
  sqliteOnly(h);
  sqliteJson(h);
});
