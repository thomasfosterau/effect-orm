/**
 * pg_duckdb: DuckDB's analytical engine inside Postgres, to query Parquet,
 * CSV, JSON, Iceberg and Delta files (local or on object storage) and to
 * run heavy aggregates over Postgres tables.
 *
 *     const sales = PgDuckdb.readParquet("s3://bucket/sales/*.parquet", "sales", {
 *       region: Column.text(),
 *       amount: Column.doublePrecision(),
 *     })
 *     db.select({ region: sales.region, total: sum(sales.amount) })
 *       .from(sales)
 *       .groupBy(sales.region)
 *
 * A file source is a table you select from: its columns are typed by what
 * you declare (DuckDB checks nothing until the query runs). Give object
 * storage credentials with `createSimpleSecret`.
 *
 * PlanetScale recommends against running analytics on the database itself
 * (MotherDuck is their suggestion), and pg_duckdb is loaded at server start:
 * on PlanetScale, enable it on the cluster first. Its functions are only
 * for the role in `duckdb.postgres_role`.
 */
import * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import { cast } from "effect/Function";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Table } from "@thomasfosterau/effect-orm";
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { type Node, raw } from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import { withLocalSettings } from "./internal/settings.ts";
import * as PgTable from "./Table.ts";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

const pg = Dialect.postgres;

/** The `pg_duckdb` extension. */
export const extension: Extension.Extension<"pg_duckdb"> = Extension.make("pg_duckdb");

/** Options passed to DuckDB's reader as `name := value`: strings, numbers, booleans. */
export type ReaderOptions = Readonly<globalThis.Record<string, string | number | boolean>>;

const literal = (value: string | number | boolean | ReadonlyArray<string>) =>
  globalThis.Array.isArray(value)
    ? `ARRAY[${value.map((item) => pg.literal(item)).join(", ")}]`
    : Predicate.isString(value)
      ? pg.literal(value)
      : String(value);

/**
 * A DuckDB reader's rows, as a table to select from. Its SQL name is
 * `never`: it belongs to no database, so any client can read it.
 */
export type Source<
  A extends string,
  B extends globalThis.Record<string, AnyColumnBuilder>,
> = PgTable.Of<Table.Table<A, Table.BindColumns<A, B>, never>>;

const source = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  fn: string,
  path: string | ReadonlyArray<string>,
  alias: A,
  columns: B,
  options: ReaderOptions,
) => {
  const table = PgTable.make(alias, columns);
  const metaResult = Table.meta(table);
  const quoteText = pg.quote(alias);
  const args = [
    literal(path),
    ...Record.toEntries(options).map(([key, value]) => `${key} := ${literal(value)}`),
  ].join(", ");
  const rebound: MutableRow = {};
  Array.forEach(Record.toEntries(metaResult.columns), ([key, column]) => {
    // SAFETY: every column of a table has a name and a config with its SQL type.
    const currentColumn = column as {
      readonly name: string;
      readonly config: { readonly sqlType: string; readonly readAs?: string };
    };
    // A DuckDB row's column is `r['name']`, of an unresolved type until cast.
    const node: Node = raw(
      `(${quoteText}[${pg.literal(currentColumn.name)}])::${currentColumn.config.sqlType}`,
    );
    rebound[key] = {
      ...column,
      node,
      selectNode: currentColumn.config.readAs
        ? raw("CAST(", node, ` AS ${currentColumn.config.readAs})`)
        : undefined,
    };
  });
  // SAFETY: `rebound` holds every column of `table`, under the same keys, with only its nodes replaced.
  const columnsOut = cast<typeof rebound, Table.BindColumns<A, B>>(rebound);
  // SAFETY: `table` with its columns rebound and its source replaced, which is what `Source` describes.
  return cast<object, Source<A, B>>({
    ...table,
    ...columnsOut,
    [Table.TableTypeId]: {
      ...metaResult,
      sqlName: "",
      columns: columnsOut,
      source: raw(`${fn}(${args}) AS ${quoteText}`),
    },
  });
};

/** Parquet files (a path, a glob, or several paths), as a table to select from. */
export const readParquet = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  path: string | ReadonlyArray<string>,
  alias: A,
  columns: B,
  options: ReaderOptions = {},
) => source("read_parquet", path, alias, columns, options);

/** CSV files, as a table to select from. */
export const readCsv = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  path: string | ReadonlyArray<string>,
  alias: A,
  columns: B,
  options: ReaderOptions = {},
) => source("read_csv", path, alias, columns, options);

/** JSON files (newline-delimited or arrays), as a table to select from. */
export const readJson = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  path: string | ReadonlyArray<string>,
  alias: A,
  columns: B,
  options: ReaderOptions = {},
) => source("read_json", path, alias, columns, options);

/** An Iceberg table, as a table to select from. */
export const icebergScan = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  path: string,
  alias: A,
  columns: B,
  options: ReaderOptions = {},
) => source("iceberg_scan", path, alias, columns, options);

/** A Delta table, as a table to select from. */
export const deltaScan = <
  const A extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  path: string,
  alias: A,
  columns: B,
  options: ReaderOptions = {},
) => source("delta_scan", path, alias, columns, options);

/**
 * Run `effect` in a transaction with `duckdb.force_execution` on, so that
 * queries over Postgres tables alone run in DuckDB too.
 */
export const withForceExecution = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  withLocalSettings(effect, [["duckdb.force_execution", "true"]]);

/** `duckdb.install_extension(name)`: install a DuckDB extension (`iceberg`, `delta`...). */
export const installExtension = (
  name: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`SELECT duckdb.install_extension(${name})`),
  );

/**
 * `duckdb.create_simple_secret`: credentials for S3, GCS or R2 storage.
 * Returns the secret's name.
 */
export const createSimpleSecret = (options: {
  readonly type: "S3" | "GCS" | "R2";
  readonly keyId: string;
  readonly secret: string;
  readonly region?: string;
  readonly sessionToken?: string;
  readonly endpoint?: string;
}): Effect.Effect<string, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ name: string }>`SELECT duckdb.create_simple_secret(
      type := ${options.type},
      key_id := ${options.keyId},
      secret := ${options.secret},
      region := ${options.region ?? ""},
      session_token := ${options.sessionToken ?? ""},
      endpoint := ${options.endpoint ?? ""}
    ) AS name`.pipe(Effect.map((rows) => String(rows[0]?.name))),
  );

/**
 * `duckdb.query(sql)`: run a SELECT in DuckDB's own SQL dialect, returning
 * plain rows.
 */
export const query = (
  duckdbSql: string,
): Effect.Effect<ReadonlyArray<MutableRow>, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<MutableRow>`SELECT * FROM duckdb.query(${duckdbSql})`,
  );
