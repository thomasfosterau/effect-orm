import { PgliteClient } from "@effect/sql-pglite";
import { defineConfig } from "@thomasfosterau/effect-orm/Cli";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../../src/index.ts";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  ...(process.env.EFFECT_ORM_TEST_EMAIL ? { email: Column.text().nullable() } : {}),
});

export default defineConfig({
  database: Database.make("app", { users }),
  dialect: Migrator.dialect,
  out: process.env.EFFECT_ORM_TEST_OUT ?? "",
  connection: PgliteClient.layer({ dataDir: process.env.EFFECT_ORM_TEST_DB ?? "" }),
});
