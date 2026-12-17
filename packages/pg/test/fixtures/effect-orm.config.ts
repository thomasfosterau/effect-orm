import { PgliteClient } from "@effect/sql-pglite";
import { defineConfig } from "@thomasfosterau/effect-orm/Cli";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../../src/index.ts";

const columns = { id: Column.integer().autoIncrement(), name: Column.text() };
const users = process.env.EFFECT_ORM_TEST_EMAIL
  ? Table.make("users", { ...columns, email: Column.text().nullable() })
  : Table.make("users", columns);

export default defineConfig({
  database: Database.make("app", { users }),
  dialect: Migrator.dialect,
  out: process.env.EFFECT_ORM_TEST_OUT ?? "",
  connection: PgliteClient.layer({ dataDir: process.env.EFFECT_ORM_TEST_DB ?? "" }),
});
