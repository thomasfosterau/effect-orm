/**
 * TimescaleDB (Apache 2 edition, as PlanetScale ships it): hypertables
 * declared with the schema, `time_bucket`, `first`/`last`, and chunk
 * management.
 *
 *     const readings = Table.make("readings", {
 *       at: Column.timestamp(),
 *       device: Column.integer(),
 *       value: Column.doublePrecision(),
 *     })
 *     const readingsByTime = Timescaledb.hypertable(readings, readings.at, {
 *       chunkInterval: "1 day",
 *       hash: { column: readings.device, partitions: 4 },
 *     })
 *     const app = Database.make("app", Timescaledb.extension, readings, readingsByTime)
 *
 *     db.select({
 *       bucket: Timescaledb.timeBucket("15 minutes", readings.at),
 *       avg: avg(readings.value),
 *       latest: Timescaledb.last(readings.value, readings.at),
 *     }).from(readings).groupBy(Timescaledb.timeBucket("15 minutes", readings.at))
 *
 * The migrator turns the table into a hypertable after creating it, and
 * changes its chunk interval in place. A hypertable can't be turned back
 * into a plain table: removing the declaration leaves it as it is.
 * Compression (the columnstore), continuous aggregates and policies belong
 * to TimescaleDB's community edition, which PlanetScale doesn't offer.
 *
 * TimescaleDB is loaded at server start: on PlanetScale, enable it on the
 * cluster first.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Equal from "effect/Equal";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Migration, Requirement, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import {
  type Aggregate,
  type Expr,
  make,
  type Node,
  param,
  raw,
  SqlNumber,
  type OrNullable,
  nullable,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import * as Predicate from "effect/Predicate";
import { numericLiteral } from "@thomasfosterau/effect-orm/internal/numeric";

const pg = Dialect.postgres;
const lit = (value: string) => pg.literal(value);

/** The `timescaledb` extension. */
export const extension: Extension.Extension<"timescaledb"> = Extension.make("timescaledb");

/** A Postgres interval, such as `"1 day"` or `"15 minutes"`. */
export type Interval = string;

// ---------------------------------------------------------------------------
// Hypertables
// ---------------------------------------------------------------------------

export interface HypertableOptions<L extends string> {
  /** How much time each chunk covers (`"7 days"` by default). */
  readonly chunkInterval?: Interval;
  /** Also split each time range by a hash of this column into `partitions` chunks. */
  readonly hash?: { readonly column: Expr<unknown, L>; readonly partitions: number };
  /** Let TimescaleDB add its default indexes (time, and hash column with time). Default `true`. */
  readonly createDefaultIndexes?: boolean;
  /** Move rows the table already holds into chunks (it must be empty otherwise). */
  readonly migrateData?: boolean;
}

export interface HypertableDefinition {
  readonly table: string;
  readonly namespace?: string;
  readonly timeColumn: string;
  readonly chunkInterval?: string;
  readonly hash?: { readonly column: string; readonly partitions: number };
  readonly createDefaultIndexes?: false;
  readonly migrateData?: true;
}

export interface Hypertable extends Requirement.Requires<"timescaledb">, SchemaObject.SchemaObject {
  readonly table: Table.AnyTable;
}

const columnName = (expr: Expr<unknown, string>, what: string): string => {
  if (expr.node._tag !== "Column")
    throw new DeclarationError({ message: `Hypertable: ${what} must be a column` });
  return expr.node.name;
};

/** Make `table` a hypertable, partitioned into chunks by `time` (a timestamp, date or integer column). */
export const hypertable = <T extends Table.AnyTable>(
  table: T,
  time: Expr<unknown, Table.Scope<T>>,
  options: HypertableOptions<Table.Scope<T>> = {},
): Hypertable => {
  const metaResult = Table.meta(table);
  return Requirement.needing<"timescaledb">()(
    SchemaObject.make(
      {
        kind: "hypertable",
        name: metaResult.sqlName,
        ...definedKeys({ namespace: metaResult.namespace }),
        snapshot: (ctx) => ({
          dependsOn: [ctx.keyOf(table), ctx.keyOf(extension)],
          definition: {
            table: metaResult.sqlName,
            ...definedKeys({ namespace: metaResult.namespace }),
            timeColumn: columnName(time, "the time column"),
            ...definedKeys({ chunkInterval: options.chunkInterval }),
            ...definedKeys({
              hash:
                options.hash !== undefined
                  ? {
                      column: columnName(options.hash.column, "the hash column"),
                      partitions: options.hash.partitions,
                    }
                  : undefined,
            }),
            ...definedKeys({
              createDefaultIndexes:
                options.createDefaultIndexes === false ? (false as const) : undefined,
            }),
            ...definedKeys({ migrateData: options.migrateData ? (true as const) : undefined }),
          } satisfies HypertableDefinition,
        }),
      },
      { table },
    ),
  );
};

const relation = (hypertableDefinition: HypertableDefinition) =>
  lit(
    Dialect.quoteQualified(
      pg,
      Option.fromUndefinedOr(hypertableDefinition.namespace),
      hypertableDefinition.table,
    ),
  );

const createHypertable = (hypertableDefinition: HypertableDefinition): Array<string> => [
  `SELECT create_hypertable(${relation(hypertableDefinition)}, by_range(${lit(hypertableDefinition.timeColumn)}${hypertableDefinition.chunkInterval !== undefined ? `, INTERVAL ${lit(hypertableDefinition.chunkInterval)}` : ""})${hypertableDefinition.createDefaultIndexes === false ? ", create_default_indexes => false" : ""}${hypertableDefinition.migrateData ? ", migrate_data => true" : ""}, if_not_exists => true)`,
  ...(hypertableDefinition.hash
    ? [
        `SELECT add_dimension(${relation(hypertableDefinition)}, by_hash(${lit(hypertableDefinition.hash.column)}, ${numericLiteral(hypertableDefinition.hash.partitions)}), if_not_exists => true)`,
      ]
    : []),
];

/** The migrator's renderer for `hypertable` objects. */
export const kinds = {
  hypertable: Migration.kind<HypertableDefinition>({
    create: (options) => createHypertable(options.definition),
    // A hypertable can't become a plain table again; dropping its table drops it.
    drop: () => [],
    replace: (before, after) => {
      const firstDefinition = before.definition;
      const secondDefinition = after.definition;
      if (
        secondDefinition.timeColumn !== firstDefinition.timeColumn ||
        !Equal.equals(secondDefinition.hash, firstDefinition.hash) ||
        secondDefinition.createDefaultIndexes !== firstDefinition.createDefaultIndexes
      ) {
        return Migration.unsupported(
          `Hypertable ${after.name}: only its chunk interval can change in place (its dimensions are fixed once it holds chunks)`,
        );
      }
      return Option.some(
        secondDefinition.chunkInterval === firstDefinition.chunkInterval
          ? []
          : [
              `SELECT set_chunk_time_interval(${relation(secondDefinition)}, INTERVAL ${lit(secondDefinition.chunkInterval ?? "7 days")})`,
            ],
      );
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: Array<string | Node> = [`${name}(`];
  args.forEach((arg, index) => parts.push(...(index ? [", ", arg] : [arg])));
  return raw(...parts, ")");
};

const interval = (id: Interval): Node => raw(param(id, Schema.String), "::interval");

export interface TimeBucketOptions {
  /** Shift the buckets by this interval. */
  readonly offset?: Interval;
  /** Align the buckets to this point in time instead of TimescaleDB's default origin. */
  readonly origin?: Date;
  /** Bucket by days, months or years in this time zone (for `timestamptz`). */
  readonly timezone?: string;
}

/**
 * `time_bucket(width, ts)`: the start of the `width` bucket (`"15 minutes"`,
 * `"1 day"`, `"1 month"`) that `ts` falls in. Group by it for downsampling.
 */
export const timeBucket = <T, L extends string>(
  width: Interval,
  ts: Expr<T, L>,
  options: TimeBucketOptions = {},
): Expr<T, L | PostgresOnly> => {
  const args: Array<Node> = [interval(width), ts.node];
  if (options.timezone !== undefined) {
    args.push(param(options.timezone, Schema.String));
    if (options.origin !== undefined)
      args.push(
        raw("origin => ", param(options.origin.toISOString(), Schema.String), "::timestamptz"),
      );
    if (options.offset !== undefined) args.push(raw('"offset" => ', interval(options.offset)));
  } else {
    if (options.offset !== undefined) args.push(raw('"offset" => ', interval(options.offset)));
    if (options.origin !== undefined)
      args.push(
        raw("origin => ", param(options.origin.toISOString(), Schema.String), "::timestamptz"),
      );
  }
  return make(call("time_bucket", args), ts.schema);
};

/** `first(value, time)`: in each group, `value` from the row with the earliest `time`. */
export const first = <T, L extends string, L2 extends string>(
  value: Expr<T, L>,
  time: Expr<unknown, L2>,
): Aggregate<Option.Option<T>, L | L2 | PostgresOnly> =>
  // SAFETY: the aggregate decodes a nullable value of the column's type, as its signature states.
  make(call("first", [value.node, time.node]), nullable(value.schema), false) as Aggregate<
    Option.Option<T>,
    L | L2 | PostgresOnly
  >;

/** `last(value, time)`: in each group, `value` from the row with the latest `time`. */
export const last = <T, L extends string, L2 extends string>(
  value: Expr<T, L>,
  time: Expr<unknown, L2>,
): Aggregate<Option.Option<T>, L | L2 | PostgresOnly> =>
  // SAFETY: the aggregate decodes a nullable value of the column's type, as its signature states.
  make(call("last", [value.node, time.node]), nullable(value.schema), false) as Aggregate<
    Option.Option<T>,
    L | L2 | PostgresOnly
  >;

/**
 * `histogram(value, min, max, buckets)`: counts of `value` in `buckets`
 * equal buckets between `min` and `max`, plus one below and one above.
 */
export const histogram = <L extends string>(
  value: Expr<OrNullable<number>, L>,
  min: number,
  max: number,
  buckets: number,
): Aggregate<Option.Option<ReadonlyArray<number>>, L | PostgresOnly> =>
  // SAFETY: the aggregate decodes a nullable array of numbers, as its signature states.
  make(
    call("histogram", [
      value.node,
      param(min, Schema.Finite),
      param(max, Schema.Finite),
      raw(param(buckets, Schema.Int), "::integer"),
    ]),
    nullable(Schema.Array(SqlNumber)),
    false,
  ) as Aggregate<Option.Option<ReadonlyArray<number>>, L | PostgresOnly>;

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

const relationOf = (table: Table.AnyTable) => {
  const tableMeta = Table.meta(table);
  return Dialect.quoteQualified(pg, Option.fromUndefinedOr(tableMeta.namespace), tableMeta.sqlName);
};

const before = (older: Interval | Date): string =>
  Predicate.isString(older)
    ? `older_than => INTERVAL ${lit(older)}`
    : `older_than => ${lit(older.toISOString())}::timestamptz`;

/** The hypertable's chunks (names of their tables), optionally only those older than an age or time. */
export const showChunks = (
  table: Table.AnyTable,
  options: { readonly olderThan?: Interval | Date } = {},
): Effect.Effect<ReadonlyArray<string>, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ chunk: string }>(
        `SELECT show_chunks(${lit(relationOf(table))}${options.olderThan !== undefined ? `, ${before(options.olderThan)}` : ""})::text AS chunk`,
      )
      .pipe(Effect.map((rows) => rows.map((row) => row.chunk))),
  );

/**
 * Drop the hypertable's chunks older than an age (`"90 days"`) or a time:
 * data retention, much cheaper than `DELETE`. Returns the dropped chunks.
 */
export const dropChunks = (
  table: Table.AnyTable,
  olderThan: Interval | Date,
): Effect.Effect<ReadonlyArray<string>, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ chunk: string }>(
        `SELECT drop_chunks(${lit(relationOf(table))}, ${before(olderThan)})::text AS chunk`,
      )
      .pipe(Effect.map((rows) => rows.map((row) => row.chunk))),
  );

/** The hypertable's total size in bytes (`hypertable_size`), indexes and TOAST included. */
export const size = (table: Table.AnyTable): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ size: SqlNullable<number | string | bigint> }>(
        `SELECT hypertable_size(${lit(relationOf(table))}) AS size`,
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.size ?? 0))),
  );

/** `approximate_row_count`: a fast estimate of the rows in a (hyper)table. */
export const approximateRowCount = (
  table: Table.AnyTable,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ n: SqlNullable<number | string | bigint> }>(
        `SELECT approximate_row_count(${lit(relationOf(table))}) AS n`,
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.n ?? 0))),
  );
