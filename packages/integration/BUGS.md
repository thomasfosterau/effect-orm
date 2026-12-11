# Bugs found by the integration suites

All seven are fixed. The reproductions below are kept as a record, and each
one has a regression test in the suites.

New bugs follow the same process. Give the bug an id, add it to
[`test/bugs.ts`](test/bugs.ts) with the databases it affects, and mark the
tests that hit it (`["B8"]` as the last argument of `test` / `seeded`, or
`// @ts-expect-error known bug B8` in type tests). Marked tests run as
**expected failures** on those databases only, so CI stays green while the bug
is open and goes red with an "unexpected pass" once it is fixed. Then delete the
entry and the markers. `KNOWN_BUGS=show pnpm vp test -t "known bug"` runs the
marked tests as ordinary tests to show how they fail.

| Id  | Area      | Databases           | Summary                                                                                      | Fix                                                                                |
| --- | --------- | ------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| B1  | pg driver | Postgres (`sql-pg`) | `Column.jsonb` values are sent as JS objects, which `@effect/sql-pg` cannot bind             | `jsonb` encodes to JSON text and decodes from the parsed value the driver returns  |
| B2  | core      | all                 | A predicate over a NULL value is NULL, but predicates decode as non-null `boolean`           | Comparisons over nullable operands are typed and decoded as `boolean \| null`      |
| B3  | pg driver | Postgres (`sql-pg`) | int8 results come back as `bigint`: `count`, `countDistinct`, `sum` and `Column.bigint` fail | Numeric aggregates and `Column.bigint` accept a number, numeric string or `bigint` |
| B4  | core      | PGlite, Postgres    | Upsert `SET` expressions render unqualified columns, ambiguous with `excluded`               | `ON CONFLICT DO UPDATE SET` qualifies column references with the table name        |
| B5  | types     | all (compile time)  | In `select({...})`, `gt(col, 30)` infers its tables as `string`: the query cannot run        | Comparison operators are overloads that keep the column's table set                |
| B6  | migrator  | PGlite, Postgres    | A trigger whose function is not declared in the database is created without the function     | Snapshots include every schema object referenced by another, transitively          |
| B7  | core      | PGlite, Postgres    | Multi-row insert where only some rows give an autoIncrement key sends `NULL` for the others  | On Postgres, omitted values in a multi-row insert are filled with `DEFAULT`        |

PGlite hid B1 and B3: it binds objects as JSON and returns int8 as numbers. A
real server with `@effect/sql-pg` (the driver a production app uses) does not,
which is why the suites run against both.

## B1. (fixed) `jsonb` values could not be bound by `@effect/sql-pg`

```ts
const docs = Table.make("docs", { data: Pg.Column.jsonb(Schema.Struct({ a: Schema.Number })) });
yield * db.insert(docs).values({ data: { a: 1 } });
// SqlError: PgConnection: Failed to encode query
// Caused by: PgTypesCodecError: Cannot infer a PostgreSQL type for [object Object]
```

`Pg.Column.jsonb(schema)` uses `schema` as the codec, so its encoded side is a
plain object. `@effect/sql-pg` infers parameter types from JS values and has no
inference for objects. Every insert into a table with a `jsonb` column fails,
defaults included (the default is bound as a parameter too).

Suggested fix: encode `jsonb` as JSON text (`Schema.fromJsonString(schema)`),
which binds as an untyped text literal that Postgres casts to `jsonb`, and
decode either text or an already parsed value, since drivers differ (PGlite
returns parsed `jsonb`).

Tests: `json > *` (shared), `jsonb operators through sql` (Postgres suite).

## B2. (fixed) Predicates over NULL decode as `boolean`

```ts
db.select({ old: gt(users.age, 30) }).from(users);
// a user with age NULL: DecodeError, Expected boolean | 0 | 1, at [2]["old"]
```

SQL comparisons with NULL yield NULL (three-valued logic), but every predicate
is an `Expr<boolean>` decoded with a non-null boolean schema. Selecting a
predicate over a nullable column fails at runtime, and the static type
(`boolean`) is wrong.

Suggested fix: type comparisons as `Expr<boolean | null>` when an operand is
nullable (or always), and decode with `NullOr`. `isNull` / `isNotNull` are
never NULL and can stay `boolean`.

Tests: `filters > a selected comparison over a NULL column is NULL, not a
DecodeError`, and the B2 type test.

## B3. (fixed) int8 values come back as `bigint` on `@effect/sql-pg`

```ts
yield * db.select({ n: count() }).from(users).one();
// DecodeError: Expected number | string, at [0]["n"]
```

`@effect/sql-pg` decodes `int8` (the type of `count(*)`, of `sum(integer)` and
of `bigint` columns) to a JS `bigint`. The aggregates decode with
`Number | NumberFromString` (written for node-postgres, which returned
strings), and `Pg.Column.bigint()` decodes with `Schema.Int`. Both reject a
`bigint`, so every `count()` fails on a real server.

Suggested fix: accept `bigint` in the aggregate decoder (e.g. a union member
that converts a safe `bigint` to `number`), and give `Pg.Column.bigint()` a
codec whose encoded side accepts `bigint`. Decide whether `bigint()` should
decode to `bigint` (exact) or `number` (convenient, lossy past 2^53).

Tests: everything that uses `count`, `countDistinct` or `sum` over integers,
and `bigint columns hold values past 2^31` (Postgres suite).

## B4. (fixed) Upsert `SET` expressions are ambiguous on Postgres

```ts
db.insert(posts)
  .values({ id: 1, authorId: 1, title: "x" })
  .onConflictDoUpdate({
    target: posts.id,
    set: { views: sql`${posts.views} + 1`.as(Schema.Number) },
  });
// INSERT ... ON CONFLICT ("id") DO UPDATE SET "views" = "views" + 1
// error: column reference "views" is ambiguous
```

`renderSet` renders column references unqualified (right for `UPDATE ... SET`
in SQLite). In `ON CONFLICT DO UPDATE`, Postgres has both the target row and
`excluded` in scope and needs `"posts"."views"`. SQLite accepts either.

Suggested fix: qualify column references in the upsert `SET` (and its `WHERE`,
when added) with the table name.

Tests: `upsert > onConflictDoUpdate with a constant and an expression over the
existing row`.

## B5. (fixed) Comparisons with a plain value widen their tables inside `select({...})`

```ts
const q = db.select({ old: gt(users.age, 30) }).from(users);
// Effect<..., ..., TableNotInQuery<string>>: not runnable
```

`binary` operators are `<T, L, R extends string = never>(left: Expr<T, L>,
right: Operand<T, R>) => Predicate<L | R>`. With a plain value on the right
there is no inference site for `R`, so TypeScript infers it from the
contextual return type, which inside a selection is `Expr<any, string>`. `R`
becomes `string`, and the query requires `TableNotInQuery<string>`. In
`where(...)` the contextual type is the query's tables, so it goes unnoticed.

Suggested fix: overloads, one for a value operand (no `R`) and one for an
expression operand; or `NoInfer` on the return type.

Tests: the B5 type test. Runtime tests annotate the predicate as a workaround.

## B6. (fixed) A trigger's undeclared function is not created

```ts
const touch = Function.trigger("touch", "BEGIN ... END");
const t = Trigger.make("t_touch", { table, timing: "BEFORE", events: ["UPDATE"], function: touch });
yield * Migrator.apply(Database.make("app", { table, t })); // touch not declared
// error: function touch() does not exist
```

`Snapshot.fromDatabase` pulls in the undeclared dependencies of columns (an
enum used by a column is created even when only the table is declared) but not
those of other schema objects. The trigger depends on `function:touch`, which
is not in the snapshot, so ordering silently ignores it and the `CREATE
TRIGGER` fails.

Suggested fix: include undeclared dependencies of every schema object, or fail
early with a clear error naming the missing object.

Tests: `a trigger's function is created even when only the trigger is
declared` (Postgres suite).

## B7. (fixed) Multi-row inserts send `NULL` for omitted autoIncrement keys

```ts
db.insert(users).values([{ id: 100, name: "A" }, { name: "B" }]);
// INSERT INTO "users" ("id", "name") VALUES ($1, $2), (NULL, $3)
// Postgres: null value in column "id" of relation "users" violates not-null constraint
```

When one row gives a column and another omits it, `compileInsert` fills the
gap with the column's default, or `NULL` when it has none. SQLite treats `NULL`
in an `INTEGER PRIMARY KEY` as "generate one"; a Postgres identity column does
not.

Suggested fix: on Postgres, fill gaps with the `DEFAULT` keyword (valid inside
`VALUES` there), and keep inlined defaults for SQLite, which has no `DEFAULT`
in `VALUES`.

Tests: `insert > rows that omit an autoIncrement key another row provides get
generated keys`.
