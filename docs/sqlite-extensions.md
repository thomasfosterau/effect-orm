# SQLite extensions

SQLite has no `CREATE EXTENSION`. An extension is either compiled into the SQLite library (FTS5, R*Tree, Geopoly and the math functions are in `node:sqlite`, D1 and libSQL) or a shared library that each connection loads (sqlite-vec, sqlean, spellfix1, SQLite's own `ext/misc`). `@thomasfosterau/effect-orm-sqlite` handles both the same way you declare a Postgres extension: as a typed value in `Database.make`.

```ts
import { Database } from "@thomasfosterau/effect-orm";
import { Column, Fts5, SqliteVec } from "@thomasfosterau/effect-orm-sqlite";
import { layer } from "@thomasfosterau/effect-orm-sqlite/Client";

const postsSearch = Fts5.table(
  "posts_search",
  { title: Column.text(), body: Column.text() },
  { content: posts },
);
const docs = SqliteVec.table("docs", {
  id: Column.integer().primaryKey(),
  embedding: Column.vector(384),
});

export const app = Database.make(
  "app",
  Fts5.extension,
  SqliteVec.extension,
  posts,
  postsSearch,
  docs,
);

// Searching uses the module's functions; the extension value is only a declaration.
db.select({
  id: postsSearch.rowid,
  title: Fts5.highlight(postsSearch, postsSearch.title, "<b>", "</b>"),
})
  .from(postsSearch)
  .where(Fts5.match(postsSearch, Fts5.terms(input)));

// Loads the database's loadable extensions (here, sqlite-vec) when the connection opens.
const Sql = layer({ filename: "app.db", extensions: [app] });
```

- **Namespaces.** Each module holds an `extension` value, which is what `Database.make` and `layer` take, and the extension's functions and tables as plain exports: `Fts5.match`, `SqliteVec.knn`, `Geopoly.area`. Nothing needs the extension value at hand to call them.
- **Column types.** `Column.vector(dims)`, `Column.int8Vector(dims)`, `Column.bitVector(dims)` (sqlite-vec) and `Column.polygon()` (Geopoly) are ordinary columns that require their extension, so a table that uses one, even an ordinary table, can only go in a database that declares the extension.
- **Type checks.** A virtual table requires its extension, so `Database.make("app", posts, postsSearch)` fails to type check: `Table "posts_search" needs extension "fts5"`. An extension that needs another one (`Extension.make("x", { requires: [...] })`) requires it as well. `Table.requires(table, ext)` adds a need that the column types don't show, such as a default that calls `uuid7()`.
- **Loading.** A built-in extension loads nothing. A loadable one loads its library into the connection: `layer({ filename, extensions })` does this when the connection opens, and `Migrator.apply` loads the database's extensions before it creates their virtual tables. `Extension.loadInto(client, ...extensions)` does the same for any client with `loadExtension`. Each library loads once per client.
- **Libraries.** `SqliteVec.extension` finds its library through the `sqlite-vec` npm package (an optional peer dependency). The others load the library of their name from the system library path (`sqlean`, `spellfix`, `uuid`...), or from wherever you point them: `Sqlean.extension.with("/opt/sqlean/sqlean")`.
- **Migrations.** The migrator records extensions in its snapshot but renders no DDL for them. Virtual tables are created with `CREATE VIRTUAL TABLE` after their extension. When a virtual table's definition changes, the migrator copies its rows to a scratch table, recreates it, and copies them back. An FTS5 index of another table is rebuilt instead. Dropping a virtual table counts as destructive, like dropping a table.

## What's included

| Module          | Extension value                                                                                               | Kind                  | Functions and tables on the namespace                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Fts5`          | `Fts5.extension`                                                                                              | built in              | `Fts5.table` (external content with sync triggers, contentless, tokenizer, prefix, detail), `match`, `rank`, `bm25`, `highlight`, `snippet`; `terms` and `phrase` for user input                                                                                           |
| `Rtree`         | `Rtree.extension`                                                                                             | built in              | `Rtree.table` (`rtree` / `rtree_i32`, auxiliary columns), `overlaps`, `within`, `contains`                                                                                                                                                                                 |
| `Geopoly`       | `Geopoly.extension`                                                                                           | built in              | `Geopoly.table` (a typed `shape` polygon column), `overlap`, `within`, `area`, `containsPoint`, `bbox`, `groupBbox`, `ccw`, `xform`, `regular`, `svg`; the column type `Column.polygon()`                                                                                  |
| `MathFunctions` | `MathFunctions.extension`                                                                                     | built in              | `sqrt`, `pow`, `log`, `ln`, `exp`, `floor`, `ceil`, `trunc`, `mod`, `pi`, the trigonometric and hyperbolic functions                                                                                                                                                       |
| `SqliteVec`     | `SqliteVec.extension`                                                                                         | loadable (npm)        | `SqliteVec.table` (`vec0`: metadata, partition key and auxiliary columns, distance metric), `knn`, `distance`, `distanceL2/L1/Cosine/Hamming`, `normalize`, `slice`, `add`, `sub`, quantization; the column types `Column.vector`, `Column.int8Vector`, `Column.bitVector` |
| `Spellfix1`     | `Spellfix1.extension`                                                                                         | loadable              | `Spellfix1.table` (a vocabulary), `match` with `top` / `scope` / `langid`, `editdist3`, `phonehash`, `translit`, `scriptcode`                                                                                                                                              |
| `Sqlean`        | `Sqlean.extension` (the bundle), `Sqlean.crypto`, `Sqlean.fuzzy`, ...                                         | loadable              | `Sqlean.Crypto`, `Fuzzy`, `Ipaddr`, `Math`, `Regexp`, `Stats`, `Text`, `Time`, `Uuid` (for example `Sqlean.Regexp.like`); `define`, `fileio` and `vsv` are declared by name                                                                                                |
| `Extensions`    | `Extensions.fts4`, `Extensions.dbstat`                                                                        | built in              | –                                                                                                                                                                                                                                                                          |
| `Extensions`    | `Extensions.series`, `uuid`, `regexp`, `percentile`, `decimal`, `sha3`, `csv`, `fileio`, `closure`, `zipfile` | loadable (`ext/misc`) | `Extensions.Series.generate`, `Uuid.uuid()`, `Regexp.matches`, `Percentile.median` / `percentile*`, `Decimal` arithmetic, `Sha3.hash`                                                                                                                                      |

Anything else is `Extension.make(name, { load, requires })`, with its functions written in your own module, and any other virtual table module is `VirtualTable.make`.

## FTS5

```ts
const postsSearch = Fts5.table(
  "posts_search",
  { title: Column.text(), body: Column.text() },
  { content: posts, tokenize: "porter unicode61" },
);

db.select({
  id: postsSearch.rowid,
  title: Fts5.highlight(postsSearch, postsSearch.title, "<b>", "</b>"),
})
  .from(postsSearch)
  .where(Fts5.match(postsSearch, Fts5.terms(input, { prefix: true })))
  .orderBy(Fts5.rank(postsSearch));
```

Every FTS5 table has a typed `rowid`. With `content: table`, the FTS5 columns are that table's columns of the same SQL name, `rowid` is its integer primary key (or `contentRowid`), triggers keep the index in step with the table, and the migrator builds the index when it creates it. `match` takes the table (search every column) or one column. `Fts5.terms(input)` makes a query of the words of a search box with FTS5's syntax characters taken literally, so user input can't produce a syntax error.

## sqlite-vec

```ts
const docs = SqliteVec.table(
  "docs",
  {
    id: Column.integer().primaryKey(),
    embedding: Column.vector(384),
    lang: Column.text(),
    body: Column.text(),
  },
  { distanceMetric: { embedding: "cosine" }, partitionKeys: ["lang"], auxiliary: ["body"] },
);

db.select({ id: docs.id, distance: SqliteVec.distance(docs) })
  .from(docs)
  .where(and(SqliteVec.knn(docs.embedding, queryEmbedding, 10), eq(docs.lang, "en")))
  .orderBy(SqliteVec.distance(docs));
```

Vectors decode to `ReadonlyArray<number>` and are sent in sqlite-vec's binary form. `vec0` doesn't parse quoted names, so its columns must have plain identifiers as names. Integer columns of a `vec0` table are bound as bigints, because `vec0` refuses an integer that `node:sqlite` sends as a float. A vector column also works in an ordinary table, where it is stored as a BLOB, with the distance functions.

## Not covered

- An entry point that SQLite can't derive from the library's file name: `@effect/sql-sqlite-node` can't pass one, so `with({ path, entryPoint })` fails when it loads.
- Loading on libSQL and D1: they can't load extensions. Their built-in ones (FTS5, R*Tree, math functions, JSON) work as declared.
- Typed functions for sqlean's `define`, `fileio` and `vsv`, and SQLite's `csv`, `fileio`, `closure` and `zipfile`: these are declared by name only.
- In tests, only the built-in extensions and sqlite-vec run for real. The sqlean, spellfix1 and `ext/misc` wrappers are checked by the SQL they render, against the extensions' docs.
