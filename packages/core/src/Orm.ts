/**
 * `Orm.make` turns table and relation definitions into a typed data access
 * API on top of `effect/sql`:
 *
 *     const db = yield* Orm.make({ users, posts }, relations)
 *
 *     yield* db.users.insert({ name: "Ada", email: "ada@example.com" })
 *     yield* db.posts.findMany({
 *       where: { status: "published", views: Orm.gt(10) },
 *       orderBy: { views: "desc" },
 *       with: { author: true }
 *     })
 *
 * There is no SQL builder here. Statements are written with the `sql` tag
 * (`sql.insert`, `sql.update`, `sql.in`, `sql.and`), rows are encoded and
 * decoded with the Schemas derived from each table, `findById` goes through
 * `SqlResolver` so concurrent lookups are batched, and errors are the
 * library's own: `SqlError`, `SchemaError`, `NoSuchElementError`.
 */
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as SqlResolver from "effect/sql/SqlResolver";
import type * as Statement from "effect/sql/Statement";
import * as Relations from "./Relations.ts";
import * as Table from "./Table.ts";

type Simplify<A> = { [K in keyof A]: A[K] } & {};
type Tables = Relations.Tables;

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export const OperatorTypeId: unique symbol = Symbol.for("effect-orm/Operator");

/** A comparison other than equality, built with `Orm.gt`, `Orm.inArray`, ... */
export interface Operator<out V> {
  readonly [OperatorTypeId]: "<>" | ">" | ">=" | "<" | "<=" | "LIKE" | "IN";
  readonly value: V | ReadonlyArray<V>;
}

const op =
  (o: Operator<unknown>[typeof OperatorTypeId]) =>
  <V>(value: V): Operator<V> => ({ [OperatorTypeId]: o, value });
export const ne = op("<>");
export const gt = op(">");
export const gte = op(">=");
export const lt = op("<");
export const lte = op("<=");
export const like = (pattern: string): Operator<string> => ({
  [OperatorTypeId]: "LIKE",
  value: pattern,
});
export const inArray = <V>(values: ReadonlyArray<V>): Operator<V> => ({
  [OperatorTypeId]: "IN",
  value: values,
});

const isOperator = (u: unknown): u is Operator<unknown> =>
  typeof u === "object" && u !== null && OperatorTypeId in u;

/** `value` (equality), `null` (IS NULL) or an operator, per column. */
export type Filter<V> = NonNullable<V> | (null extends V ? null : never) | Operator<NonNullable<V>>;

/** Column identifiers for hand-written fragments: `(c, sql) => sql\`${c.views} > ${10}\`` */
export type ColumnIdentifiers<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Columns<T>]: Statement.Identifier;
};

export type Where<T extends Table.AnyTable> =
  | { readonly [K in keyof Table.Columns<T>]?: Filter<Table.ColumnType<Table.Columns<T>[K]>> }
  | ((columns: ColumnIdentifiers<T>, sql: SqlClient.SqlClient) => Statement.Fragment);

export type OrderBy<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Columns<T>]?: "asc" | "desc";
};

/** Pass to `update` / `delete` to touch every row. Omitting a filter is not an option. */
export const all: unique symbol = Symbol.for("effect-orm/all");

// ---------------------------------------------------------------------------
// Find options and result types
// ---------------------------------------------------------------------------

type TargetOf<R> = R extends { readonly target: infer T extends string } ? T : never;

export type WithOptions<TS extends Tables, Rels, K extends keyof TS> = {
  readonly [R in keyof Relations.Of<Rels, K>]?:
    | true
    | NestedOptions<TS, Rels, TargetOf<Relations.Of<Rels, K>[R]>>;
};

export interface NestedOptions<TS extends Tables, Rels, K extends keyof TS> {
  readonly where?: Where<TS[K]>;
  readonly orderBy?: OrderBy<TS[K]>;
  readonly with?: WithOptions<TS, Rels, K>;
}

export interface FindOptions<TS extends Tables, Rels, K extends keyof TS> extends NestedOptions<
  TS,
  Rels,
  K
> {
  readonly limit?: number;
  readonly offset?: number;
}

type WithOf<O> = O extends { readonly with: infer W } ? W : {};

export type Result<TS extends Tables, Rels, K extends keyof TS, O> = Simplify<
  Table.Select<TS[K]> & {
    readonly [R in keyof WithOf<O> & keyof Relations.Of<Rels, K>]: RelationResult<
      TS,
      Rels,
      Relations.Of<Rels, K>[R],
      WithOf<O>[R]
    >;
  }
>;

type RelationResult<TS extends Tables, Rels, Rel, O> =
  Rel extends Relations.Many<infer T extends keyof TS & string>
    ? ReadonlyArray<Result<TS, Rels, T, O>>
    : Rel extends Relations.One<infer T extends keyof TS & string, infer Nullable>
      ? Result<TS, Rels, T, O> | (Nullable extends true ? null : never)
      : never;

/** Rejects `with` keys that are not relations of the table (at any depth). */
type CheckWith<TS extends Tables, Rels, K extends keyof TS, O> = O extends {
  readonly with: infer W;
}
  ? {
      readonly with: {
        readonly [R in keyof W]: R extends keyof Relations.Of<Rels, K>
          ? W[R] extends true
            ? true
            : W[R] & CheckWith<TS, Rels, TargetOf<Relations.Of<Rels, K>[R]>, W[R]>
          : `"${R & string}" is not a relation of "${K & string}"`;
      };
    }
  : unknown;

export type QueryError = SqlError | Schema.SchemaError;

// ---------------------------------------------------------------------------
// The generated API
// ---------------------------------------------------------------------------

type PrimaryKeyType<T extends Table.AnyTable> = Table.ColumnType<
  Table.Columns<T>[Table.PrimaryKey<T>]
>;

export interface Repository<TS extends Tables, Rels, K extends keyof TS & string> {
  readonly table: TS[K];
  /** Insert one row and return it as stored (defaults applied). */
  readonly insert: (row: Table.Insert<TS[K]>) => Effect.Effect<Table.Select<TS[K]>, QueryError>;
  readonly insertMany: (
    rows: ReadonlyArray<Table.Insert<TS[K]>>,
  ) => Effect.Effect<ReadonlyArray<Table.Select<TS[K]>>, QueryError>;
  /** Update matching rows (or `Orm.all`) and return them. */
  readonly update: (
    where: Where<TS[K]> | typeof all,
    values: Table.Update<TS[K]>,
  ) => Effect.Effect<ReadonlyArray<Table.Select<TS[K]>>, QueryError>;
  /** Delete matching rows (or `Orm.all`) and return them. */
  readonly delete: (
    where: Where<TS[K]> | typeof all,
  ) => Effect.Effect<ReadonlyArray<Table.Select<TS[K]>>, QueryError>;
  readonly findMany: {
    (): Effect.Effect<ReadonlyArray<Table.Select<TS[K]>>, QueryError>;
    <const O extends FindOptions<TS, Rels, K>>(
      options: O & CheckWith<TS, Rels, K, O>,
    ): Effect.Effect<ReadonlyArray<Result<TS, Rels, K, O>>, QueryError>;
  };
  readonly findFirst: {
    (): Effect.Effect<Option.Option<Table.Select<TS[K]>>, QueryError>;
    <const O extends FindOptions<TS, Rels, K>>(
      options: O & CheckWith<TS, Rels, K, O>,
    ): Effect.Effect<Option.Option<Result<TS, Rels, K, O>>, QueryError>;
  };
  /**
   * Look up a row by primary key. Concurrent calls are batched into one
   * `WHERE id IN (...)` query by `SqlResolver`.
   */
  readonly findById: {
    (
      id: PrimaryKeyType<TS[K]>,
    ): Effect.Effect<Table.Select<TS[K]>, QueryError | Cause.NoSuchElementError>;
    <const O extends NestedOptions<TS, Rels, K>>(
      id: PrimaryKeyType<TS[K]>,
      options: O & CheckWith<TS, Rels, K, O>,
    ): Effect.Effect<Result<TS, Rels, K, O>, QueryError | Cause.NoSuchElementError>;
  };
  /** Run hand-written SQL and decode the rows as this table's rows. */
  readonly query: (
    f: (
      columns: ColumnIdentifiers<TS[K]> & { readonly $table: Statement.Identifier },
      sql: SqlClient.SqlClient,
    ) => Statement.Statement<object>,
  ) => Effect.Effect<ReadonlyArray<Table.Select<TS[K]>>, QueryError>;
}

export type Db<TS extends Tables, Rels> = {
  readonly [K in keyof TS & string]: Repository<TS, Rels, K>;
} & {
  /** The underlying client, for anything the generated API does not cover. */
  readonly sql: SqlClient.SqlClient;
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
};

/** Tables must be registered under their own name, so relations can refer to them. */
type CheckTables<TS extends Tables> = {
  readonly [K in keyof TS]: TS[K] & { readonly [Table.TableTypeId]: { readonly name: K } };
};

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

type AnyRow = Record<string, unknown>;

export function make<const TS extends Tables>(
  schema: TS & CheckTables<TS>,
): Effect.Effect<Db<TS, {}>, never, SqlClient.SqlClient>;
export function make<const TS extends Tables, const Rels extends Relations.Config<TS>>(
  schema: TS & CheckTables<TS>,
  relations: Rels,
): Effect.Effect<Db<TS, Rels>, never, SqlClient.SqlClient>;
export function make(
  schema: Tables,
  relationsConfig?: Relations.Config<any>,
): Effect.Effect<Db<any, any>, never, SqlClient.SqlClient> {
  return Effect.gen(function* () {
    // Column names are explicit in the table definitions, so the client's
    // name transforms must not be applied on top of them.
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const tables = schema as Tables;
    const relations: Record<string, Record<string, Relations.Any>> = {};
    for (const [k, f] of Object.entries(relationsConfig ?? {})) {
      relations[k] = (f as (r: Relations.Builder<any, any>) => Record<string, Relations.Any>)(
        Relations.builder,
      );
    }

    const empty = sql.literal("");
    const cols = (t: Table.AnyTable) => Table.meta(t).columns;
    const nameOf = (t: Table.AnyTable) => Table.meta(t).name;
    const identifiers = (t: Table.AnyTable) => {
      const out: Record<string, Statement.Identifier> = { $table: sql(nameOf(t)) };
      for (const c of Object.values(cols(t))) out[c.key] = sql(c.name);
      return out as any;
    };

    const encode = (schema: Schema.Codec<any, any, never, never>, value: unknown) =>
      Schema.encodeUnknownEffect(schema)(value);

    const decodeRows = (t: Table.AnyTable, rows: ReadonlyArray<unknown>) =>
      Schema.decodeUnknownEffect(Schema.Array(Table.selectSchema(t)))(rows) as Effect.Effect<
        ReadonlyArray<AnyRow>,
        Schema.SchemaError
      >;

    // -- WHERE -----------------------------------------------------------------

    const condition = (col: Table.AnyColumn, filter: unknown) =>
      Effect.gen(function* () {
        const id = sql(col.name);
        if (filter === null) return sql`${id} IS NULL`;
        if (!isOperator(filter)) return sql`${id} = ${yield* encode(col.codec, filter)}`;
        const o = filter[OperatorTypeId];
        if (o === "IN") {
          const values = filter.value as ReadonlyArray<unknown>;
          if (values.length === 0) return sql.literal("1 = 0");
          return sql.in(col.name, yield* encode(Schema.Array(col.codec), values));
        }
        const value = o === "LIKE" ? filter.value : yield* encode(col.codec, filter.value);
        return sql`${id} ${sql.literal(o)} ${value}`;
      });

    const whereClause = (t: Table.AnyTable, where: unknown) =>
      Effect.gen(function* () {
        if (where === undefined || where === all) return [] as Array<Statement.Fragment>;
        if (typeof where === "function") return [where(identifiers(t), sql) as Statement.Fragment];
        const out: Array<Statement.Fragment> = [];
        for (const [key, filter] of Object.entries(where as AnyRow)) {
          const col = cols(t)[key];
          if (col && filter !== undefined) out.push(yield* condition(col, filter));
        }
        return out;
      });

    const whereSql = (clauses: ReadonlyArray<Statement.Fragment>) =>
      clauses.length ? sql` WHERE ${sql.and(clauses)}` : empty;

    /** Mutations need an explicit filter, or `Orm.all`. */
    const requireFilter = (
      t: Table.AnyTable,
      op: string,
      where: unknown,
      clauses: ReadonlyArray<unknown>,
    ) =>
      where !== all && clauses.length === 0
        ? Effect.die(
            new Error(`${op} on "${nameOf(t)}" without a filter. Pass Orm.all to touch every row.`),
          )
        : Effect.void;

    // -- SELECT ----------------------------------------------------------------

    const selectRows = (
      t: Table.AnyTable,
      options: FindOptions<any, any, any>,
      extra: ReadonlyArray<Statement.Fragment> = [],
    ) =>
      Effect.gen(function* () {
        const clauses = [...extra, ...(yield* whereClause(t, options.where))];
        const order = Object.entries(options.orderBy ?? {}).flatMap(([k, dir]) => {
          const col = cols(t)[k];
          return col ? [sql`${sql(col.name)} ${sql.literal(dir === "desc" ? "DESC" : "ASC")}`] : [];
        });
        const rows = yield* sql`SELECT * FROM ${sql(nameOf(t))}${whereSql(clauses)}${
          order.length ? sql` ORDER BY ${sql.csv(order)}` : empty
        }${options.limit !== undefined || options.offset !== undefined ? sql` LIMIT ${options.limit ?? -1}` : empty}${
          options.offset !== undefined ? sql` OFFSET ${options.offset}` : empty
        }`;
        const decoded = yield* decodeRows(t, rows);
        return yield* loadRelations(nameOf(t), decoded, options.with);
      });

    // -- Relations -------------------------------------------------------------

    /**
     * Load each requested relation with one `WHERE to IN (...)` query per
     * relation and level, then stitch the children onto their parents.
     */
    const loadRelations = (
      tableName: string,
      rows: ReadonlyArray<AnyRow>,
      withOptions: Record<string, true | NestedOptions<any, any, any>> | undefined,
    ): Effect.Effect<ReadonlyArray<AnyRow>, QueryError> =>
      Effect.gen(function* () {
        const entries = Object.entries(withOptions ?? {});
        if (entries.length === 0 || rows.length === 0) return rows;
        const loaded = yield* Effect.forEach(
          entries,
          ([key, opts]) =>
            Effect.gen(function* () {
              const rel = relations[tableName]?.[key];
              if (!rel) return yield* Effect.die(new Error(`Unknown relation ${tableName}.${key}`));
              const target = tables[rel.target]!;
              const toCol = cols(target)[rel.to]!;
              const keys = Arr.dedupeWith(
                rows.map((r) => r[rel.from]).filter((v) => v !== null),
                Equal.equals,
              );
              const nested = opts === true ? {} : opts;
              const children =
                keys.length === 0
                  ? []
                  : yield* selectRows(target, nested, [
                      sql.in(toCol.name, yield* encode(Schema.Array(toCol.codec), keys)),
                    ]);
              const groups = MutableHashMap.empty<unknown, Array<AnyRow>>();
              for (const child of children) {
                const group = MutableHashMap.get(groups, child[rel.to]);
                if (Option.isSome(group)) group.value.push(child);
                else MutableHashMap.set(groups, child[rel.to], [child]);
              }
              return { key, rel, groups };
            }),
          { concurrency: "unbounded" },
        );
        return rows.map((row) => {
          const out: AnyRow = { ...row };
          for (const { groups, key, rel } of loaded) {
            const group =
              row[rel.from] === null
                ? []
                : Option.getOrElse(MutableHashMap.get(groups, row[rel.from]), () => []);
            out[key] = rel._tag === "Many" ? group : (group[0] ?? null);
          }
          return out;
        });
      });

    // -- INSERT ----------------------------------------------------------------

    /** Fill in defaults the application knows about (typed, per-row and null). */
    const applyDefaults = (t: Table.AnyTable, row: AnyRow): AnyRow => {
      const out: AnyRow = { ...row };
      for (const col of Object.values(cols(t))) {
        if (out[col.key] !== undefined) continue;
        const c = col.config;
        if (c.defaultFn) out[col.key] = c.defaultFn();
        else if (c.defaultValue) out[col.key] = c.defaultValue.value;
        else if (!c.notNull && !c.defaultSql) out[col.key] = null;
      }
      return out;
    };

    const insertMany = (t: Table.AnyTable, rows: ReadonlyArray<AnyRow>) =>
      Effect.gen(function* () {
        const encoded = yield* encode(
          Schema.Array(Table.insertSchema(t)),
          rows.map((r) => applyDefaults(t, r)),
        ) as Effect.Effect<ReadonlyArray<AnyRow>, Schema.SchemaError>;
        // Rows still missing columns rely on SQL defaults (autoincrement,
        // defaultSql). SQLite has no DEFAULT inside VALUES, so rows are
        // grouped by shape and inserted per group.
        const groups = new Map<string, Array<AnyRow>>();
        for (const row of encoded) {
          const shape = Object.keys(row).sort().join(",");
          groups.set(shape, [...(groups.get(shape) ?? []), row]);
        }
        const table = sql(nameOf(t));
        const results = yield* Effect.forEach(groups.values(), (group) =>
          Object.keys(group[0]!).length === 0
            ? Effect.map(
                Effect.forEach(group, () => sql`INSERT INTO ${table} DEFAULT VALUES RETURNING *`),
                Arr.flatten,
              )
            : sql`INSERT INTO ${table} ${sql.insert(group as Arr.NonEmptyArray<AnyRow>).returning("*")}`,
        );
        return yield* decodeRows(t, results.flat());
      });

    // -- Repositories ----------------------------------------------------------

    const repository = (t: Table.AnyTable) => {
      const name = nameOf(t);
      const span = <A, E, R>(op: string) =>
        Effect.withSpan(`${name}.${op}`) as (
          self: Effect.Effect<A, E, R>,
        ) => Effect.Effect<A, E, R>;
      const table = sql(name);

      const pk = Table.primaryKey(t);
      const byId =
        pk &&
        SqlResolver.findById({
          Id: pk.codec,
          Result: Table.selectSchema(t),
          ResultId: (row: AnyRow) => row[pk.key],
          execute: (ids) => sql`SELECT * FROM ${table} WHERE ${sql.in(pk.name, ids)}`,
        });

      return {
        table: t,
        insert: (row: AnyRow) =>
          insertMany(t, [row]).pipe(
            Effect.map((rows) => rows[0]!),
            span("insert"),
          ),
        insertMany: (rows: ReadonlyArray<AnyRow>) => insertMany(t, rows).pipe(span("insertMany")),
        update: (where: unknown, values: AnyRow) =>
          Effect.gen(function* () {
            const clauses = yield* whereClause(t, where);
            yield* requireFilter(t, "update", where, clauses);
            const encoded = (yield* encode(Table.updateSchema(t), values)) as AnyRow;
            if (Object.keys(encoded).length === 0)
              return yield* Effect.die(new Error(`update on "${name}" with no values`));
            const rows =
              yield* sql`UPDATE ${table} SET ${sql.update(encoded)}${whereSql(clauses)} RETURNING *`;
            return yield* decodeRows(t, rows);
          }).pipe(span("update")),
        delete: (where: unknown) =>
          Effect.gen(function* () {
            const clauses = yield* whereClause(t, where);
            yield* requireFilter(t, "delete", where, clauses);
            const rows = yield* sql`DELETE FROM ${table}${whereSql(clauses)} RETURNING *`;
            return yield* decodeRows(t, rows);
          }).pipe(span("delete")),
        findMany: (options: FindOptions<any, any, any> = {}) =>
          selectRows(t, options).pipe(span("findMany")),
        findFirst: (options: FindOptions<any, any, any> = {}) =>
          selectRows(t, { ...options, limit: 1 }).pipe(Effect.map(Arr.head), span("findFirst")),
        findById: (id: unknown, options: NestedOptions<any, any, any> = {}) =>
          byId
            ? SqlResolver.request(id, byId).pipe(
                Effect.flatMap((row) => loadRelations(name, [row as AnyRow], options.with)),
                Effect.map((rows) => rows[0]!),
                span("findById"),
              )
            : Effect.die(new Error(`"${name}" has no single-column primary key`)),
        query: (f: (c: any, s: SqlClient.SqlClient) => Statement.Statement<object>) =>
          Effect.flatMap(f(identifiers(t), sql), (rows) => decodeRows(t, rows)).pipe(span("query")),
      };
    };

    const db: Record<string, unknown> = { sql, transaction: sql.withTransaction };
    for (const [key, t] of Object.entries(tables)) db[key] = repository(t);
    return db as unknown as Db<any, any>;
  });
}
