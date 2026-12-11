# How effect-orm composes with `effect/sql` (Effect 4.2)

An audit of where the library builds on Effect 4.2's SQL modules and where it
reimplements or bypasses them, with findings ranked by impact and a concrete
recommendation for each. Checked against `effect@4.2.0` source
(`effect/src/sql/*`, `effect/src/reactivity/Reactivity.ts`) and the 4.2.0
drivers in the lockfile, at `main` = `cf1a098`.

Behaviour claims marked **(probed)** are pinned by
`packages/sqlite/test/effect-sql-audit.test.ts`, which runs on
`@effect/sql-sqlite-node` against the current code.

## Summary

The foundation is right. Every statement runs through
`SqlClient.unsafe(...).withoutTransform`, so effect-orm inherits the driver's
connection handling, transactions and savepoints, statement spans, and
classified `SqlError`s, and builders are `Effectable` values that compose with
`retry`, `timeout`, `withTransaction` and friends. Nothing in the execution
path fights Effect SQL.

The gaps are at the edges where Effect SQL offers more than a string-and-params
call can reach:

| #   | Impact | Finding                                                                                        | Roadmap  |
| --- | ------ | ---------------------------------------------------------------------------------------------- | -------- |
| 1   | High   | Queries compile to strings, not `Statement.Fragment`s: no interop with `` sql`…` `` either way | new      |
| 2   | High   | Writes don't touch `Reactivity`; no reactive queries                                           | 5.6      |
| 3   | High   | Dialect is guessed from `driver` with a regex instead of the compiler's dialect                | new      |
| 4   | Medium | Builder queries and `SqlClient.SqlClient` can silently be different clients (transactions)     | 1.2      |
| 5   | Medium | No streaming, and most SQLite drivers can't stream                                             | new      |
| 6   | Medium | `SqlClient.SafeIntegers` breaks integer columns                                                | new      |
| 7   | Medium | Spans duplicate the driver's attributes and use non-standard values                            | new      |
| 8   | Medium | Error types don't follow Effect 4 conventions (`Data` vs `Schema` errors, `NotFoundError`)     | new      |
| 9   | Medium | 4.2 transaction features (`BeginTransaction`, `afterCommit`, `batch`) not surfaced             | 5.1, 5.4 |
| 10  | Medium | No `SqlResolver` batching                                                                      | 5.3      |
| 11  | Low    | No bridge to `Model.Class` / `SqlModel` / `SqlSchema`                                          | new      |
| 12  | Low    | Own migrator vs `effect/sql/Migrator`: right call, but no interop                              | 3        |
| 13  | Low    | Replica routing: module-level cursor, no failover                                              | 5        |

## What already composes well

- **One execution path.** `Connection.executeRaw` calls
  `sql.unsafe(compiled.sql, params).withoutTransform`. The driver acquires the
  connection (or borrows the transaction's), opens the statement span with
  `db.query.text`, `db.system.name`, `db.namespace`, and maps driver errors to
  `SqlError` with a typed `reason`.
- **Transactions are Effect's.** `db.transaction` is the primary's
  `withTransaction`, so nesting becomes savepoints, and a builder query run
  inside `sql.withTransaction(...)` from the environment joins that
  transaction **(probed)**. Replica routing checks
  `primary.transactionService`, so reads inside a transaction stay on the
  primary.
- **`SqlError` passes through unchanged**, with its reason: a duplicate insert
  fails with `SqlError` whose `reason._tag` is `"UniqueViolation"`
  **(probed)**. So `Effect.retry({ while: e => e.isRetryable })` and
  `Effect.catchReason` work on builder queries as on raw `sql`.
- **`withoutTransform` is the right choice.** effect-orm owns column naming
  (`.named("created_at")`), so the client's `transformQueryNames` /
  `transformResultNames` and `Statement.CurrentTransformer` must not apply
  twice. Worth one sentence in the README so users with a camelCase-transform
  client aren't surprised.
- **Migrations run inside `withTransaction`**, with a Postgres advisory
  transaction lock, and the SQLite migrator correctly toggles
  `PRAGMA foreign_keys` outside the transaction.
- **The Alchemy bindings reuse the `@effect/sql-*` drivers** through
  Alchemy's deferred clients instead of wrapping driver libraries directly.

## Findings

### 1. Queries are strings, not Fragments (High)

`Dialect.Compiler` renders SQL text with its own placeholders (`?` / `$n`) and
quoting, then hands `(string, params)` to `sql.unsafe`. Effect SQL's own
compiler, which owns placeholders, identifier escaping and custom parameter
types, never sees the structure. Consequences:

- A builder query can't be used inside `` sql`…` `` (as a subquery, CTE or
  `INSERT ... SELECT`), and an Effect `sql` fragment can't be used inside a
  builder. effect-orm's `sql` tag (`Expr.sql`) treats an Effect `Fragment` as
  a bound parameter.
- Both libraries export a tag called `sql`, with different semantics. Code
  that imports both has to rename one.
- Driver parameter helpers are unreachable: `PgClient`'s `sql.json(...)`
  (a `PgTypes.jsonb` custom) and anything a user registers in
  `PgClient`'s `types` registry. B1 was fixed by binding JSON as text with a
  `::jsonb` cast; the driver already has a typed path for this.

Because `toSQL()` already produces text plus params, a bridge is possible
today **(probed)**:

```ts
const { sql: text, params } = query.toSQL();
const sub = Statement.fragment([Statement.literal(text, params)]);
const count = sql`SELECT count(*) AS n FROM (${sub}) AS sub`;
```

That only works by accident on SQLite: on Postgres the literal's `$1`
placeholders are not renumbered when the outer statement has parameters of its
own, and `toSQL()` params are not schema-encoded.

**Recommendation.** Make the compiler's output a `Statement.Fragment`:
`Statement.literal` for SQL text, `Statement.identifier` for quoted names, and
`Statement.parameter` for (encoded) values. Then:

- execution becomes ``sql`${fragment}`.withoutTransform`` and the driver numbers
  placeholders and binds parameters;
- builders gain `.toFragment()` (effectful, since encoding is) so they embed in
  `` sql`…` ``;
- `Expr.sql` accepts an Effect `Fragment` as an interpolation and inlines it;
- dialect packages can emit `Statement.custom` segments (e.g. Postgres jsonb)
  instead of casts.

`toSQL()` can stay for previews by compiling the fragment with
`sql.compile()`. The ORM `Dialect` keeps what Effect's compiler doesn't know
(`noLimit`, `defaultInValues`, literals for DDL and views).

### 2. Writes don't touch `Reactivity` (High)

`SqlClient.make` requires the `Reactivity` service, `sql.reactive(keys,
effect)` re-runs an effect when its keys are invalidated, and inside
`withTransaction` invalidations are deferred until the outermost commit (and
dropped on rollback). effect-orm writes never invalidate anything: a stream
from `sql.reactive(["users"], db.select().from(users))` does not re-run after
`db.insert(users)` **(probed)**.

The client already knows every table a write touches, and often the keys.

**Recommendation.** Capture `Reactivity` in `Client.make` (it is always
present where a `SqlClient` was built, so builder `R` stays `never`). Wrap
insert/update/delete with `reactivity.mutation(keys, effect)`, keyed by table
SQL name, plus primary-key values when the statement pins them
(`{ users: [id] }`). Add `query.reactive()` (and `reactiveMailbox`) on select
builders that derives its keys from the query's FROM and JOIN tables. Transactions then get commit-time invalidation for free.
This is roadmap 5.6, and it can reuse Effect's mechanism rather than a new
one.

```ts
// sketch, in Query.ts
reactive(): Stream.Stream<ReadonlyArray<Row>, QueryError> {
  const { from, joins } = this.state
  const keys = [from, ...joins.map((j) => j.table)].map((t) => Table.meta(t).sqlName)
  return this.state.conn.primary.reactive(keys, this.asEffect())
}
```

### 3. Dialect detection by regex (High)

`Client.ts` picks the dialect with `/pg|postgres/i.test(primary.driver)` and
falls back to SQLite. `driver` is documented as a package-name identifier
("pg", "pglite", "sqlite-node"), not a dialect. A `mysql2` or `mssql` client
becomes "sqlite" silently and produces wrong SQL; a third-party Postgres
driver whose name lacks "pg" would too.

**Recommendation.** Use the client's compiler dialect, which every driver
declares:

```ts
const dialect = primary.onDialectOrElse({
  pg: () => postgres,
  sqlite: () => sqlite,
  orElse: () => {
    throw new Error(`effect-orm does not support ${primary.driver} yet`);
  },
});
```

Keep `driver` only for driver-specific behaviour within a dialect (streaming,
D1's missing transactions, PGlite vs node-postgres value shapes).

### 4. Two SqlClients that look like one (Medium)

When `Client.connect(app, { primary: SqliteClient.make(...) })` builds its own
client, `SqlClient.SqlClient` in the environment is a different client with a
different `transactionService`. Raw `sql.withTransaction(...)` from the
environment then does not include builder queries, and nothing warns. The
safe path is `db.sql` / `db.transaction`, but code written against Effect SQL
reaches for the service.

**Recommendation.** The decided service-first API (`Client.Service`,
`Db.layer({ app: { primary, replicas } })`) is the place to fix this: have
`Db.layer` also provide `SqlClient.SqlClient` for the default (or only)
database, and expose per-database clients as `Db.app.sql`. Document that a
transaction opened on any other client does not cover builder queries.

### 5. No streaming (Medium)

There is no `.stream()` on select. `Statement.stream` exists, but per driver
in 4.2.0: `@effect/sql-pg` streams through a cursor, `@effect/sql-pglite`
implements it, and `@effect/sql-sqlite-node`, `@effect/sql-d1` and
`@effect/sql-libsql` die with "executeStream not implemented" **(probed on
sqlite-node)**.

**Recommendation.** Add `select(...).stream()` that runs the fragment's
`.stream`, decodes each row with the selection schema
(`Stream.mapEffect(Schema.decodeUnknownEffect(plan.schema))`), and maps errors
as `asEffect` does. On drivers without `executeStream`, fall back by driver
name to keyset pagination over the primary key (or document "loads all
rows"). Never let the defect reach users.

### 6. `SafeIntegers` breaks integer columns (Medium)

`SqlClient.SafeIntegers` is the Effect-wide switch for reading integers as
`bigint` (the SQLite drivers honour it). With it on, selecting
`Column.integer()` fails with `DecodeError` **(probed)**: column codecs
expect `number`, while only aggregate results use the tolerant `SqlNumber`.
Postgres int8 has the same shape on `@effect/sql-pg` (B3 was fixed for
aggregates and `Column.bigint`).

**Recommendation.** Give integer column codecs an encoded side of
`number | bigint` (like `SqlNumber`), or have `Column.bigint` decode to
`bigint` and honour `SafeIntegers` deliberately. Either way, add a test that
runs the integration suite with `SafeIntegers` on.

### 7. Tracing (Medium)

Each query gets an `effect-orm.<operation>` span around the driver's
statement span, and `executeRaw` annotates it with `db.query.text` and
`db.system.name`. The driver's child span already carries both, with the
OpenTelemetry values (`postgresql`, `sqlite`); the parent repeats them with
effect-orm's dialect name (`postgres`). Backends that aggregate on
`db.system.name` see two systems. The span is also created for every query
with `Effect.gen` + `withSpan` even when tracing is off.

**Recommendation.** Drop the duplicated attributes from the parent span and
add what only effect-orm knows: `db.operation.name` (`SELECT`, `INSERT`...),
`db.collection.name` (the table), and the database name from the declaration.
Name the span `SELECT users` per the OTel database conventions or let users
pick, as Effect does with `Statement.SpanNameGenerator`. Use
`Effect.fnUntraced` in the execution helpers (Effect's own guidance for
library hot paths).

### 8. Error types (Medium)

- `EncodeError`, `DecodeError` and `NotFoundError` are `Data.TaggedError`.
  Effect 4 and `effect/sql` use `Schema.TaggedError`, which can cross RPC,
  cluster and workflow boundaries and appear in `HttpApi` error schemas.
- `.one()` fails with its own `NotFoundError`; `SqlSchema.findOne` and
  `SqlModel.makeRepository().findById` use `Cause.NoSuchElementError`.
  Handlers that catch the Effect one miss the ORM one.
- `DecodeError` / `EncodeError` wrap `Schema.SchemaError`; Effect SQL's schema
  helpers fail with `SchemaError` directly. Wrapping is useful (it adds the
  SQL), so keep it, but keep the `cause` typed.

**Recommendation.** Move the three errors to `Schema.TaggedError` (with
`Schema.Defect()` or the SQL text as fields). Consider failing `.one()` with
`Cause.NoSuchElementError`, or make `NotFoundError` carry the same tag
semantics so `Effect.catchNoSuchElement`-style handling works. Keep passing
`SqlError` through untouched.

### 9. 4.2 transaction features aren't surfaced (Medium)

Effect 4.2 already provides most of roadmap 5.1 and 5.4:

- `SqlClient.BeginTransaction` sets isolation level and access mode for one
  top-level transaction (`BEGIN ISOLATION LEVEL SERIALIZABLE`).
- `sql.batch([...])` (new in 4.2) runs statements on one connection, in one
  round trip and one implicit transaction on Postgres and libSQL. It is also
  how to set `set_config('app.tenant', ..., true)` before a query for
  row-level security.
- `sql.afterCommit(effect)` runs work once the outermost transaction commits.

**Recommendation.** Implement `db.transaction(effect, { isolationLevel,
accessMode, deferrable })` by rendering the `BEGIN` per dialect and providing
`BeginTransaction`, not by issuing `SET TRANSACTION`. Implement `db.batch` on
`sql.batch` once builders produce Fragments (finding 1). Build the decided
automatic read-your-writes on `afterCommit`: record written tables in the
request's state when the write commits, not when it is issued, so a rolled
back write does not pin reads to the primary. Document the
`Effect.retry({ while: e => e.reason._tag === "SerializationError" })` pattern
from the `withTransaction` docs.

### 10. No request batching (Medium)

`SqlResolver.findById` / `grouped` / `ordered` turn concurrent lookups into
one `IN (...)` query. effect-orm has none, and roadmap 5.3 plans it.

**Recommendation.** A table-aware wrapper over `SqlResolver.findById` needs
little new code: `Id` is the primary key column's schema, `Result` is
`Table.schema(users)`, `execute` is `db.select().from(users).where(inArray(users.id, ids))`
(which also routes to the right database and replica). Sketch:

```ts
const byId = Resolver.findById(db, users); // SqlResolver over the builders
const user = byId.execute(1); // an Effect; concurrent calls share one query
```

### 11. No bridge to `Model.Class` / `SqlModel` / `SqlSchema` (Low)

Effect users define entities with `Model.Class` (select, insert, update and
json variants) and `SqlModel.makeRepository`. effect-orm's `Table` holds the
same information (row, insert and update schemas) but neither side can use
the other's.

**Recommendation.** Offer `Table.toModel(users)` (or variant schemas
`Table.schemas(users).insert`, `.update`, `.json`) so API layers can reuse
them, and consider `Table.fromModel(User, { id: Column.integer()... })` later.
`SqlSchema` isn't needed internally: builders already decode with the
selection's schema.

### 12. Migrator (Low)

effect-orm has its own declarative migrator (state table
`_effect_orm_schema`, snapshot diff, dependency ordering) instead of
`effect/sql/Migrator`, which is an ordered list of hand-written effects
tracked in `effect_sql_migrations`. That is the right call: Effect's migrator
can't diff a declaration. Two interop points are cheap:

- Accept an `effect/sql/Migrator` `Loader` (or `fromRecord` effects) as data
  steps in the `Database.add(next, step)` version chain, so projects already
  on Effect's migrator can adopt effect-orm incrementally.
- Report lock contention the way Effect's `MigrationError` does (a `Locked`
  kind), and consider `sql.batch` for applying a plan in one round trip on
  Postgres.

### 13. Replica routing (Low)

The round-robin cursor lives in a module-level `WeakMap` mutated outside
Effect, and a replica that fails with `ConnectionError` is still picked.

**Recommendation.** Keep the cursor in the `Connection` (a `Ref` or a plain
counter on the object), and on `ConnectionError` from a replica retry the read
on another replica or the primary, behind an option.

## Suggested order

1. Dialect from `onDialectOrElse` (3): tiny, removes a silent wrong-SQL risk.
2. Fragments (1): the largest change and the one that unlocks `batch`,
   driver custom types and raw-SQL interop.
3. Reactivity (2) and `afterCommit`-based read-your-writes (9) together.
4. Errors (8), SafeIntegers (6) and tracing (7) as one cleanup pass.
5. Streaming (5), resolvers (10), Model bridge (11) as roadmap Phase 5 items.
