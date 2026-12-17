/**
 * The SQLite suites again with `SqlClient.SafeIntegers` on, so every
 * integer column, boolean, timestamp and predicate is read from a `bigint`.
 */
import { describe } from "vite-plus/test";
import { sqliteSafeIntegers as h } from "./harness.ts";
import { suites } from "./suites/index.ts";
import { sqliteJson } from "./suites/json-dialects.ts";
import { sqliteOnly } from "./suites/sqlite.ts";

describe(h.name, () => {
  suites.forEach((suite) => suite(h));
  sqliteOnly(h);
  sqliteJson(h);
});
