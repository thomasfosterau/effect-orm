# @thomasfosterau/effect-orm-sqlite

SQLite for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): column types, DDL, the migrator, a client layer over `@effect/sql-sqlite-node`, and typed modules for SQLite extensions.

```sh
npm install effect @thomasfosterau/effect-orm @thomasfosterau/effect-orm-sqlite
```

```ts
import * as Effect from "effect/Effect";
import { Client, Database, eq } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Table, layer } from "@thomasfosterau/effect-orm-sqlite";

const todos = Table.make("todos", {
  id: Column.integer().autoIncrement(),
  title: Column.text(),
  done: Column.boolean().default(false),
});

const app = Database.make("app", todos);

const program = Effect.gen(function* () {
  yield* Migrator.apply(app);
  const db = yield* Client.make(app);
  yield* db.insert(todos).values({ title: "Write docs" });
  return yield* db.select().from(todos).where(eq(todos.done, false));
});

Effect.runPromise(program.pipe(Effect.provide(layer({ filename: "app.db" }))));
```

## What's in it

- **Columns:** the portable core types plus SQLite's own (`blob`, `json`, `bigint` decoding to a JS `bigint`); booleans bind as 0/1 and timestamps as epoch milliseconds.
- **SQLite-only syntax:** the `Sqlite.Sqlite` function namespace, `Sqlite.Json` (`json_patch`), triggers with `Trigger.make`.
- **Migrations:** `Migrator` rebuilds tables for changes `ALTER TABLE` can't make, with foreign keys switched off around the rebuild and checked afterwards.
- **Extensions:** `Fts5`, `Rtree`, `Geopoly`, `MathFunctions`, `SqliteVec` (optional peer `sqlite-vec`), `Spellfix1`, `Sqlean` and `VirtualTable`, loaded by `layer({ extensions })` and the migrator.

Full documentation: [the repository README](https://github.com/thomasfosterau/effect-orm#readme).

## License

MIT
