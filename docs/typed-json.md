# Typed JSON: design and prototype

Status: prototype, in `@thomasfosterau/effect-orm` (`Json`), `@thomasfosterau/effect-orm-pg` (`Pg.Json`, `Pg.Column.json`) and `@thomasfosterau/effect-orm-sqlite` (`Sqlite.Json`). Tested on SQLite, PGlite and a real Postgres server.

## The goal

A JSON column is declared with an Effect Schema. Every JSON operation should follow that schema: paths are checked and autocomplete, values written into a document are typed and encoded with the schema at that path, and results decode with the sub-schema, so a `DateTimeUtcFromString` inside JSON comes back as a `DateTime`. Advanced operations (containment, aggregation into nested JSON, unnesting arrays into rows, SQL/JSON path) should not need raw `sql` strings.

```ts
const Profile = Schema.Struct({
  age: Schema.Number,
  address: Schema.Struct({ city: Schema.String, zip: Schema.optionalKey(Schema.String) }),
  tags: Schema.Array(Schema.String),
  scores: Schema.Record(Schema.String, Schema.Number),
  pets: Schema.Array(Schema.Struct({ kind: Schema.Literals(["cat", "dog"]), name: Schema.String })),
  joined: Schema.DateTimeUtcFromString,
});

const users = Table.make("users", {
  id: Pg.Column.integer().autoIncrement(),
  profile: Pg.Column.jsonb(Profile), // Sqlite.Column.json(Profile) on SQLite
});
```

## How other ORMs do it

|                     | Typed column                                                | Path access                                                                                                                    | Operators                                                                       | Aggregation into JSON                                                           | Unnest to rows |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------- |
| **Drizzle** (v1 rc) | `.$type<T>()`, type only, no runtime check                  | Raw `sql` only                                                                                                                 | None built in; users write `sql\`${col}->>'x'\``                                | Raw `sql` (the relational API uses it internally)                               | Raw `sql`      |
| **Prisma** (v7)     | Untyped `Json` unless you add `prisma-json-types-generator` | `where: { col: { path: ["a","b"], equals } }` (array path on Postgres, string on MySQL), filter only, cannot select a sub-path | `string_contains`, `array_contains`, `array_starts_with`..., filter only        | Not exposed                                                                     | Not exposed    |
| **Kysely**          | Column type in the DB interface                             | `eb.ref("col", "->").key("a").at(0)`, typed from the column type; `at()` always nullable                                       | Generic `eb(left, "@>", right)` with typed operands but no JSON-specific typing | `jsonArrayFrom` / `jsonObjectFrom` helpers per dialect, typed from the subquery | Raw `sql`      |

What we take: Kysely's idea that path results are typed from the column and that a missing step makes the result nullable; Prisma's array path. What we add: a real runtime codec (validated in and out, transformations at any depth), typed writes, typed aggregation, table-valued functions in `FROM`, and one portable API that renders to both Postgres and SQLite.

## The API

### Portable functions (`Json`, core)

| Function                               | Postgres                                                           | SQLite                                               | Type                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `Json.get(col, ...path)`               | `col -> 'a' -> 0`                                                  | `col -> '$.a[0]'`                                    | `JsonExpr<At<T, path>>`                                                                    |
| `Json.value(col, ...path)`             | `(col ->> 'age')::double precision`                                | `col ->> '$.age'`                                    | `Expr<scalar>`, for `where` / `orderBy` / arithmetic. Only scalar paths are accepted.      |
| `Json.typeOf(col, ...path)`            | `jsonb_typeof`                                                     | `json_type`, normalised                              | `Option` of `"object" \| "array" \| "string" \| "number" \| "boolean" \| "null"`           |
| `Json.arrayLength(col, ...path)`       | `jsonb_array_length`                                               | `json_array_length`                                  | array paths only                                                                           |
| `Json.set(col, path, value)`           | `jsonb_set`                                                        | `json_set`                                           | value typed and encoded with the schema at `path`                                          |
| `Json.append(col, arrayPath, element)` | `jsonb_set(.., coalesce(..) \|\| jsonb_build_array($1))`           | `json_insert(.., '$.a[#]', ..)`                      | array paths only, element typed                                                            |
| `Json.remove(col, ...path)`            | `#-`                                                               | `json_remove`                                        | only optional keys, record keys and array elements, so the result still matches the schema |
| `Json.object({ k: expr })`             | `jsonb_build_object`                                               | `json_object`                                        | `{ k: ExprType<expr> }`                                                                    |
| `Json.array(...exprs)`                 | `jsonb_build_array`                                                | `json_array`                                         | tuple                                                                                      |
| `Json.literal(schema, value)`          | `$1::jsonb`                                                        | `json(?)`                                            | a typed JSON value to compare against                                                      |
| `Json.agg(expr, { orderBy, filter })`  | `coalesce(jsonb_agg(.. ORDER BY ..) FILTER (WHERE ..), '[]')`      | `json_group_array(.. ORDER BY ..) FILTER (WHERE ..)` | `ReadonlyArray<T>`, never `NULL`                                                           |
| `Json.objectAgg(key, value)`           | `jsonb_object_agg`                                                 | `json_group_object`                                  | `Record<string, T>`                                                                        |
| `Json.elements(arrayExpr, alias)`      | `jsonb_array_elements(..) WITH ORDINALITY AS a(value, ordinality)` | `json_each(..) AS a`                                 | a joinable source with `value: JsonExpr<Element>` and `index: number`                      |
| `Json.entries(objectExpr, alias)`      | `jsonb_each(..) AS a(key, value)`                                  | `json_each(..) AS a`                                 | a joinable source with `key: string` and `value: JsonExpr<Value>`                          |

```ts
// Read nested values, typed and decoded (DateTime included)
db.select({
  city: Json.get(users.profile, "address", "city"), // string
  zip: Json.get(users.profile, "address", "zip"), // Option<string> (optional key)
  firstTag: Json.get(users.profile, "tags", 0), // Option<string> (index may be missing)
  joined: Json.get(users.profile, "joined"), // DateTime.Utc
}).from(users);

// Filter and sort on scalars as SQL values
db.select().from(users).where(gt(Json.value(users.profile, "age"), 30));

// Typed updates
db.update(users).set({ profile: Json.set(users.profile, ["address", "city"], "Paris") }).where(...);
db.update(users).set({ profile: Json.append(users.profile, ["tags"], "admin") }).all();
db.update(users).set({ profile: Json.remove(users.profile, "address", "zip") }).where(...);

// Nested results in one query: the building block for a future relational API
db.select({
  name: users.name,
  posts: Json.agg(Json.object({ id: posts.id, title: posts.title }), {
    orderBy: desc(posts.id),
    filter: isNotNull(posts.id),
  }),
})
  .from(users)
  .leftJoin(posts, eq(posts.authorId, users.id))
  .groupBy(users.id, users.name);
// ReadonlyArray<{ name: string; posts: ReadonlyArray<{ id: number; title: string }> }>

// Unnest an array into rows, then read and filter its elements
const pet = Json.elements(Json.get(users.profile, "pets"), "pet");
db.select({ owner: users.name, pet: Json.value(pet.value, "name"), i: pet.index })
  .from(users)
  .crossJoin(pet)
  .where(eq(Json.value(pet.value, "kind"), "cat"));
```

### Postgres only (`Pg.Json`)

Containment and key existence exist only for `jsonb`; the functions take `JsonInput<"jsonb">`, so passing a `Pg.Column.json` column is a type error.

| Function                                                            | SQL                                                | Type                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------ |
| `contains(col, pattern)` / `containedBy(col, doc)`                  | `@>` / `<@`                                        | `pattern` is a deep partial of the document (arrays match subsets) |
| `hasKey(col, key)`, `hasAnyKey(col, keys)`, `hasAllKeys(col, keys)` | `?` / `?\|` / `?&`                                 | keys of the object, or string elements of an array                 |
| `merge(col, patch)`                                                 | `\|\|`                                             | shallow `Partial<T>`                                               |
| `stripNulls(col)`                                                   | `jsonb_strip_nulls`                                | same document type                                                 |
| `pathExists(col, path, vars?)`, `pathMatch(col, path, vars?)`       | `jsonb_path_exists`, `jsonb_path_match`            | predicates; path and variables are bound parameters                |
| `pathQuery(col, path, schema, vars?)`, `pathQueryFirst(...)`        | `jsonb_path_query_array`, `jsonb_path_query_first` | decoded with the schema you give (the path language is not typed)  |

`Pg.Column.json(schema)` adds the `json` type. The portable functions work on it; those that need `jsonb` cast internally (`jsonb_set(col::jsonb, ...)::json`).

### SQLite only (`Sqlite.Json`)

`patch(col, mergePatch)` is `json_patch` (RFC 7396: deep merge, `null` removes a key). The type only lets `null` remove optional keys. `valid(col)` is `json_valid`.

## Design decisions

1. **A JSON column is marked at the type level, on its codec.** `Pg.Column.jsonb(S)` returns a column whose codec type carries a `JsonBrand<"jsonb", S["Type"]>`; every `JsonExpr` carries the same brand. The functions accept `JsonInput<K>` (a JSON column or a `JsonExpr`), so `Json.get(users.name, ...)` is rejected, and `Pg.Json.contains` can demand `jsonb`. At runtime the column's config holds the document schema.

2. **Paths are tuples checked against the document type.** `Path<T>` is the union of every key/index tuple (depth 6), which gives autocomplete on each argument. `At<T, P>` adds `null` when a step may be missing: an optional key, a record key, an array index (not a tuple's), a union member without the key, or a nullable column. That matches SQL, where a missing key is `NULL`. `Get<T, P>` is the declared type without that `null`, used for writes.

3. **The sub-schema is found at runtime by walking the Schema AST**, following `Suspend` and encodings (so `Schema.Class` documents work), and decoding with it. Unions are walked member by member. Known limit: schemas that rename keys in their encoding (`encodeKeys`) cannot be navigated by their type-side key; the walk throws a clear error when the key is not found.

4. **JSON results travel as JSON text on every database.** A `JsonExpr` renders a `selectNode` that casts to `::text` on Postgres, and decodes with `fromJsonString(subSchema)`. Without this, SQLite returns JSON text while Postgres drivers return parsed values, and a JSON string scalar (`"abc"`) cannot be told apart from JSON text (`'"abc"'`). Plain JSON columns are unchanged (decoded as before).

5. **Comparing with a JSON expression binds a JSON parameter.** Expressions gained an optional `bind` (how a plain value is bound against them). JSON expressions bind `$1::jsonb` / `json(?)`, so `eq(Json.get(col, "status"), "active")` compares JSON with JSON on both databases. `Json.value` binds the scalar instead, and on SQLite encodes booleans as `0 / 1` to match `->>`.

6. **Portable SQL through a `Variant` node.** Expressions stay dialect-neutral; a new AST node holds one rendering per dialect and the compiler picks it. A function with no rendering for a dialect fails at compile time with a clear message.

7. **Table-valued functions are joinable sources.** `Json.elements` / `Json.entries` return a table-like value with its own alias, joined with the new `crossJoin` (or `leftJoin ... ON`). The source records the tables it reads, and joining it before them is a type error (`This source reads table "users": join it before this source.`). Postgres treats functions in `FROM` as implicitly `LATERAL`; SQLite's table-valued functions can read earlier tables too.

8. **Paths and keys are literals, values are parameters.** Path steps are rendered as escaped SQL string literals (Postgres needs a known type to choose between `-> text` and `-> int`). Values, patterns, SQL/JSON paths and their variables are always bound parameters.

## Known limits and next steps

- **Scalars of non-JSON types inside `Json.object` / `Json.agg`** are decoded with the column's codec applied to the JSON value. That is right for numbers, text and booleans (SQLite booleans arrive as `0 / 1`, which the codec accepts), but a Postgres `timestamptz` renders as an ISO string in JSON while its codec expects a `Date`. Next step: a "JSON form" per column codec.
- **`Pg.Json.contains` patterns** are typed on the document's Type side but sent as plain JSON, not encoded with the schema (a schema cannot encode a partial document). Fine for plain JSON; use the stored form for transformed values.
- **SQLite JSONB** (the `jsonb()` blob format of SQLite 3.45+) is not supported yet; JSON is stored as text.
- **Subqueries**: `jsonArrayFrom(subquery)` (Kysely-style correlated nesting) needs subqueries in the builder first. With them, `Json.agg` + lateral joins give the planned relational API (roadmap Phase 8) its query layer.
- **Indexes**: GIN indexes (`jsonb_ops`, `jsonb_path_ops`) and expression indexes on `Json.value(...)` should become declarable in `Index.make`.
- **Typed SQL/JSON path**: the path language is untyped today; a template type for simple paths (`$.a.b`) is possible later.
- Depth of autocompleted paths is limited to 6 to keep the checker fast.
