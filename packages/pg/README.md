# @thomasfosterau/effect-orm-pg

Postgres for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): column types, schema objects, the migrator, and typed modules for Postgres-only syntax and extensions. It works with any `effect/sql` Postgres driver (`@effect/sql-pg`, `@effect/sql-pglite`, ...), which you install yourself.

```sh
npm install effect @effect/sql-pg @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg
```

```ts
import { PgClient } from "@effect/sql-pg";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Client, Database } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Table } from "@thomasfosterau/effect-orm-pg";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  profile: Column.jsonb(Schema.Struct({ bio: Schema.String })),
  createdAt: Column.timestamp().named("created_at").defaultSql("now()"),
});

const app = Database.make("app", users);
class Db extends Client.Service<Db>()("app/Db", [app]) {}

const DbLive = Db.layer({ app: PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!) }) });

const program = Effect.gen(function* () {
  yield* Migrator.apply(app);
  const db = yield* Db;
  yield* db.select().from(users);
});
```

## What's in it

- **Columns and tables:** every native type (`jsonb`, `uuid`, arrays, `timestamptz`, `numeric`, `bytea`, enums, domains, ...), identity and generated columns, partitioning, Postgres schemas (`PgSchema`), materialized views.
- **Postgres-only syntax:** `DISTINCT ON`, row locks, `Pg.Postgres` functions, `Pg.Json` (containment, SQL/JSON path), full-text and trigram search (`Search`).
- **Functions and triggers:** typed `Function.make` with PL/pgSQL bodies (`Plpgsql`), `Trigger.make`.
- **Roles and grants:** `Role.make` / `Role.grant`, managed by the migrator.
- **Extensions as typed modules:** `Postgis`, `Pgvector`, `Pgvectorscale`, `Timescaledb`, `PgCron`, `PgPartman`, `Hypopg`, `PgSqueeze`, `Roaringbitmap`, `PgHintPlan`, `PgDuckdb`, `Wal2json`, `Tin`, and the contrib ones in `Extensions`. Using an extension's type or function without declaring the extension is a type error.
- **Migrations:** `Migrator` (`plan`, `apply`, `baseline`, `history`), `Catalog.verify` against the live database, and `DrizzleKit` to take over a drizzle-kit folder.

Full documentation: [the repository README](https://github.com/thomasfosterau/effect-orm#readme).

## License

MIT
