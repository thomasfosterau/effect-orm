/**
 * The live database, read from Postgres's catalogs, and `verify`: compare it
 * with a declaration to find drift.
 *
 * Rows use drizzle-kit's entity shapes (`DrizzleKit.Row`), so one comparison
 * serves both a drizzle-kit folder and a live database.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Match from "effect/Match";
import * as HashSet from "effect/HashSet";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Dialect, Migration, Snapshot, type Database } from "@thomasfosterau/effect-orm";
import * as DrizzleKit from "./DrizzleKit.ts";
import * as Predicate from "effect/Predicate";

/** Tables that hold migration bookkeeping, not the schema. */
const bookkeeping = [Migration.stateTable, "__alchemy_migrations", "__drizzle_migrations"];

const userSchemas = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`;

const notExtension = (oid: string, catalog: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = ${oid} AND d.classid = '${catalog}'::regclass AND d.deptype = 'e')`;

/**
 * Read the database's schemas, tables, columns, constraints, indexes, enums
 * and views from the catalogs, skipping system schemas, extension-owned objects
 * and migration bookkeeping tables.
 */
const action = (code: string) =>
  ({ a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" })[code] ?? null;

const list = <A>(value: unknown): Array<A> =>
  // SAFETY: the caller names the element type of the catalog's array column.
  Array.isArray(value) ? value : Predicate.isString(value) ? (parseArray(value) as Array<A>) : [];

export const read = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const query = <A extends object>(text: string) =>
    sql.unsafe<A>(text).withoutTransform.pipe(Effect.map((rows) => [...rows]));

  const tables = yield* query<{ schema: string; name: string; rls: boolean }>(`
    SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND ${userSchemas} AND NOT c.relispartition
      AND c.relname NOT IN (${bookkeeping.map((text) => `'${text}'`).join(", ")})
      AND ${notExtension("c.oid", "pg_class")}`);
  const known = HashSet.fromIterable(tables.map((table) => `${table.schema}.${table.name}`));
  const ofKnown = <R extends { schema: string; table: string }>(rows: Array<R>) =>
    rows.filter((row) => HashSet.has(known, `${row.schema}.${row.table}`));

  const columns = ofKnown(
    yield* query<{
      schema: string;
      table: string;
      name: string;
      type: string;
      typeSchema: SqlNullable<string>;
      notNull: boolean;
      default: SqlNullable<string>;
      identity: string;
      generated: string;
      generatedAs: SqlNullable<string>;
    }>(`
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type,
      CASE WHEN t.typtype = 'e' THEN tn.nspname END AS "typeSchema",
      a.attnotnull AS "notNull",
      CASE WHEN a.attgenerated = '' THEN pg_get_expr(ad.adbin, ad.adrelid) END AS default,
      a.attidentity::text AS identity, a.attgenerated::text AS generated,
      CASE WHEN a.attgenerated <> '' THEN pg_get_expr(ad.adbin, ad.adrelid) END AS "generatedAs"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid JOIN pg_namespace tn ON tn.oid = t.typnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped AND ${userSchemas}
    ORDER BY a.attnum`),
  );

  const constraints = ofKnown(
    yield* query<{
      schema: string;
      table: string;
      name: string;
      type: string;
      columns: Array<string>;
      schemaTo: SqlNullable<string>;
      tableTo: SqlNullable<string>;
      columnsTo: SqlNullable<Array<string>>;
      onUpdate: string;
      onDelete: string;
      nullsNotDistinct: boolean;
      definition: string;
    }>(`
    SELECT n.nspname AS schema, c.relname AS "table", k.conname AS name, k.contype::text AS type,
      ARRAY(SELECT attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
        JOIN pg_attribute ON attrelid = k.conrelid AND attnum = u.n ORDER BY u.i) AS columns,
      fn.nspname AS "schemaTo", f.relname AS "tableTo",
      ARRAY(SELECT attname::text FROM unnest(k.confkey) WITH ORDINALITY u(n, i)
        JOIN pg_attribute ON attrelid = k.confrelid AND attnum = u.n ORDER BY u.i) AS "columnsTo",
      k.confupdtype::text AS "onUpdate", k.confdeltype::text AS "onDelete",
      -- indnullsnotdistinct arrived in Postgres 15; read through to_jsonb so 14 sees NULL.
      COALESCE((SELECT (to_jsonb(x) ->> 'indnullsnotdistinct')::boolean
        FROM pg_index x WHERE x.indexrelid = k.conindid), false) AS "nullsNotDistinct",
      pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class f ON f.oid = k.confrelid LEFT JOIN pg_namespace fn ON fn.oid = f.relnamespace
    WHERE k.contype IN ('p', 'u', 'f', 'c') AND ${userSchemas}`),
  );

  const indexes = ofKnown(
    yield* query<{
      schema: string;
      table: string;
      name: string;
      unique: boolean;
      method: string;
      where: SqlNullable<string>;
      with: SqlNullable<string>;
      keys: Array<string>;
      expressions: Array<boolean>;
      descending: Array<boolean>;
      nullsFirst: Array<boolean>;
      opclassDefault: Array<boolean>;
      opclasses: Array<string>;
    }>(`
    SELECT n.nspname AS schema, c.relname AS "table", ic.relname AS name, i.indisunique AS unique,
      am.amname AS method, pg_get_expr(i.indpred, i.indrelid) AS where,
      array_to_string(ic.reloptions, ',') AS with,
      ARRAY(SELECT CASE WHEN i.indkey[k] = 0 THEN pg_get_indexdef(i.indexrelid, k + 1, true)
              ELSE (SELECT attname::text FROM pg_attribute WHERE attrelid = i.indrelid AND attnum = i.indkey[k]) END
            FROM generate_series(0, i.indnkeyatts - 1) k ORDER BY k) AS keys,
      ARRAY(SELECT i.indkey[k] = 0 FROM generate_series(0, i.indnkeyatts - 1) k ORDER BY k) AS expressions,
      ARRAY(SELECT (i.indoption[k] & 1) = 1 FROM generate_series(0, i.indnkeyatts - 1) k ORDER BY k) AS descending,
      ARRAY(SELECT (i.indoption[k] & 2) = 2 FROM generate_series(0, i.indnkeyatts - 1) k ORDER BY k) AS "nullsFirst",
      ARRAY(SELECT oc.opcdefault FROM generate_series(0, i.indnkeyatts - 1) k
              JOIN pg_opclass oc ON oc.oid = i.indclass[k] ORDER BY k) AS "opclassDefault",
      ARRAY(SELECT oc.opcname FROM generate_series(0, i.indnkeyatts - 1) k
              JOIN pg_opclass oc ON oc.oid = i.indclass[k] ORDER BY k) AS opclasses
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_am am ON am.oid = ic.relam
    WHERE ${userSchemas} AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)`),
  );

  const enums = yield* query<{ schema: string; name: string; values: Array<string> }>(`
    SELECT n.nspname AS schema, t.typname AS name,
      ARRAY(SELECT enumlabel::text FROM pg_enum WHERE enumtypid = t.oid ORDER BY enumsortorder) AS values
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype = 'e' AND ${userSchemas} AND ${notExtension("t.oid", "pg_type")}`);

  const views = yield* query<{
    schema: string;
    name: string;
    definition: string;
    materialized: boolean;
  }>(`
    SELECT n.nspname AS schema, c.relname AS name, pg_get_viewdef(c.oid, true) AS definition,
      c.relkind = 'm' AS materialized
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${userSchemas} AND ${notExtension("c.oid", "pg_class")}`);

  const extensions = yield* query<{ name: string; schema: string }>(`
    SELECT e.extname AS name, n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname <> 'plpgsql'`);

  const schemas = yield* query<{ name: string }>(`
    SELECT n.nspname AS name FROM pg_namespace n
    WHERE ${userSchemas} AND n.nspname <> 'public' AND ${notExtension("n.oid", "pg_namespace")}`);

  // Arrays arrive as JS arrays from most drivers, and as Postgres array text from some.

  const rows: Array<DrizzleKit.Row> = [
    ...tables.map((table) => ({
      entityType: "tables",
      schema: table.schema,
      name: table.name,
      isRlsEnabled: table.rls,
    })),
    ...columns.map((column) => ({
      entityType: "columns",
      schema: column.schema,
      table: column.table,
      name: column.name,
      // An enum's type name, like drizzle-kit's, without its schema.
      type:
        column.typeSchema === null
          ? column.type
          : column.type.replace(/^.*\./, "").replace(/"/g, ""),
      typeSchema: column.typeSchema,
      notNull: column.notNull,
      dimensions: 0,
      default: column.default,
      generated: column.generated === "" ? null : { type: "stored", as: column.generatedAs },
      identity:
        column.identity === ""
          ? null
          : { name: "", type: column.identity === "a" ? "always" : "byDefault" },
    })),
    ...constraints.flatMap((constraint): Array<DrizzleKit.Row> => {
      const common = {
        schema: constraint.schema,
        table: constraint.table,
        name: constraint.name,
        columns: list<string>(constraint.columns),
      };
      return Match.value(constraint.type).pipe(
        Match.when("p", () => [{ entityType: "pks", ...common }]),
        Match.when("u", () => [
          { entityType: "uniques", ...common, nullsNotDistinct: constraint.nullsNotDistinct },
        ]),
        Match.when("f", () => [
          {
            entityType: "fks",
            ...common,
            schemaTo: constraint.schemaTo,
            tableTo: constraint.tableTo,
            columnsTo: list<string>(constraint.columnsTo),
            onUpdate: action(constraint.onUpdate),
            onDelete: action(constraint.onDelete),
          },
        ]),
        Match.orElse(() => [
          {
            entityType: "checks",
            schema: constraint.schema,
            table: constraint.table,
            name: constraint.name,
            value: constraint.definition,
          },
        ]),
      );
    }),
    ...indexes.map((index) => {
      const keys = list<string>(index.keys);
      const expressions = list<boolean>(index.expressions);
      const descending = list<boolean>(index.descending);
      const nullsFirst = list<boolean>(index.nullsFirst);
      const opclassDefault = list<boolean>(index.opclassDefault);
      const opclasses = list<string>(index.opclasses);
      return {
        entityType: "indexes",
        schema: index.schema,
        table: index.table,
        name: index.name,
        columns: keys.map((value, position) => ({
          value,
          isExpression: expressions[position] === true,
          asc: descending[position] !== true,
          nullsFirst: nullsFirst[position] === true,
          opclass:
            opclassDefault[position] === false
              ? { name: opclasses[position] ?? "", default: false }
              : null,
        })),
        isUnique: index.unique,
        where: index.where,
        with: index.with ?? "",
        method: index.method,
      };
    }),
    ...enums.map((entry) => ({
      entityType: "enums",
      schema: entry.schema,
      name: entry.name,
      values: list<string>(entry.values),
    })),
    ...views.map((view) => ({ entityType: "views", ...view })),
    ...extensions.map((extension) => ({ entityType: "extensions", ...extension })),
    ...schemas.map((node) => ({ entityType: "schemas", name: node.name })),
  ];
  return { id: "live", rows, extensions: true };
}).pipe(Effect.withSpan("effect-orm.catalog.read"));

const parseArray = (text: string): Array<unknown> => {
  const inner = text.replace(/^\{|\}$/g, "");
  if (inner === "") return [];
  return (inner.match(/("([^"\\]|\\.)*"|[^,]+)/g) ?? [])
    .map((state) => (state.startsWith('"') ? state.slice(1, -1).replace(/\\(.)/g, "$1") : state))
    .map((state) => (state === "t" ? true : state === "f" ? false : state));
};

/**
 * Compare the live database with a declaration: drift detection. Pass the
 * declared database, or the snapshot you recorded (the newest
 * `snapshot.json`, or the migrator's state). Differences mean the database
 * is not what the migrations say it should be.
 */
export const verify = (declared: Database.AnyDatabase | Snapshot.Snapshot) =>
  Effect.map(read, (state) =>
    DrizzleKit.compare(
      "version" in declared ? declared : Snapshot.fromDatabase(declared, Dialect.postgres),
      state,
    ),
  ).pipe(Effect.withSpan("effect-orm.verify"));
