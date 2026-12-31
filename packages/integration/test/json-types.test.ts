/**
 * Type-level tests for the typed JSON functions, checked by `vp check` (the
 * runtime body is empty). `@ts-expect-error` lines assert that a mistake is
 * rejected at compile time.
 */
import * as Option from "effect/Option";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { type Client, Database, eq, type Expr, gt, Json, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const Profile = Schema.Struct({
  age: Schema.Finite,
  address: Schema.Struct({ city: Schema.String, zip: Schema.optionalKey(Schema.String) }),
  tags: Schema.Array(Schema.String),
  scores: Schema.Record(Schema.String, Schema.Finite),
  pair: Schema.Tuple([Schema.String, Schema.Finite]),
  joined: Schema.DateTimeUtcFromString,
  nickname: Schema.optionalKey(Schema.String),
  pets: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const users = Table.make("users", {
  id: Pg.Column.integer().autoIncrement(),
  profile: Pg.Column.jsonb(Profile),
  extra: Pg.Column.jsonb(Schema.Struct({ note: Schema.String })).nullable(),
  text: Pg.Column.json(Profile),
  name: Pg.Column.text(),
});
const posts = Table.make("posts", {
  id: Pg.Column.integer().autoIncrement(),
  userId: Pg.Column.integer(),
});
const app = Database.make("app", { users, posts });
declare const db: Client.Client<typeof app>;

const lite = Table.make("lite", { doc: Sqlite.Column.json(Profile) });

type Result<E> = E extends Expr.Expr<infer T, any> ? T : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("Json types", () => {
  it("compiles", () => {});
});

export const jsonTypeTests = () => {
  check("get follows the schema, adding null for steps that may be missing", () => {
    expectTypeOf<Result<ReturnType<typeof get1>>>().toEqualTypeOf<string>();
    expectTypeOf<Result<ReturnType<typeof get2>>>().toEqualTypeOf<Option.Option<string>>();
    expectTypeOf<Result<ReturnType<typeof get3>>>().toEqualTypeOf<Option.Option<string>>();
    expectTypeOf<Result<ReturnType<typeof get4>>>().toEqualTypeOf<Option.Option<number>>();
    expectTypeOf<Result<ReturnType<typeof get5>>>().toEqualTypeOf<number>();
    expectTypeOf<Result<ReturnType<typeof get6>>>().toEqualTypeOf<DateTime.Utc>();
    expectTypeOf<Result<ReturnType<typeof get7>>>().toEqualTypeOf<Option.Option<string>>();
    expectTypeOf<Result<ReturnType<typeof get8>>>().toEqualTypeOf<{
      readonly city: string;
      readonly zip?: string;
    }>();
    expectTypeOf<Result<ReturnType<typeof get9>>>().toEqualTypeOf<Option.Option<string>>();
  });

  check("rejects paths the schema does not have", () => {
    // @ts-expect-error not a key of the profile
    Json.get(users.profile, "adress");
    // @ts-expect-error tags is an array: index it with a number
    Json.get(users.profile, "tags", "first");
    // @ts-expect-error only JSON columns are accepted
    Json.get(users.name, "length");
    // @ts-expect-error value() needs a scalar
    Json.value(users.profile, "address");
  });

  check("set, append and remove check values and paths", () => {
    Json.set(users.profile, ["address", "city"], "Paris");
    // @ts-expect-error city is a string
    Json.set(users.profile, ["address", "city"], 1);
    Json.append(users.profile, ["tags"], "x");
    // @ts-expect-error tags holds strings
    Json.append(users.profile, ["tags"], 1);
    // @ts-expect-error address is not an array
    Json.append(users.profile, ["address"], "x");
    Json.remove(users.profile, "nickname");
    Json.remove(users.profile, "scores", "math");
    Json.remove(users.profile, "tags", 0);
    // @ts-expect-error age is required: removing it would break the schema
    Json.remove(users.profile, "age");
  });

  check("value, object and agg are typed", () => {
    const selectQuery = db
      .select({
        age: Json.value(users.profile, "age"),
        card: Json.object({ id: users.id, city: Json.get(users.profile, "address", "city") }),
        ids: Json.agg(posts.id),
      })
      .from(users)
      .innerJoin(posts, eq(posts.userId, users.id))
      .where(gt(Json.value(users.profile, "age"), 30))
      .groupBy(users.id);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly age: number;
        readonly card: { readonly id: number; readonly city: string };
        readonly ids: ReadonlyArray<number>;
      }>
    >();
  });

  check("elements and entries join as sources, after the table they read", () => {
    const pet = Json.elements(Json.get(users.profile, "pets"), "pet");
    const firstSelectQuery = db
      .select({ id: users.id, pet: Json.value(pet.value, "name"), i: pet.index })
      .from(users)
      .crossJoin(pet);
    expectTypeOf<Rows<typeof firstSelectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly pet: string; readonly i: number }>
    >();
    // @ts-expect-error the source reads users, which is not in the query
    db.select().from(posts).crossJoin(pet);
    // @ts-expect-error address is not an array
    Json.elements(Json.get(users.profile, "address"), "a");
    const score = Json.entries(Json.get(users.profile, "scores"), "score");
    const secondSelectQuery = db
      .select({ k: score.key, v: score.value })
      .from(users)
      .crossJoin(score);
    expectTypeOf<Rows<typeof secondSelectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly k: string; readonly v: number }>
    >();
  });

  check("Pg.Json operators need jsonb and follow the schema", () => {
    Pg.Json.contains(users.profile, { tags: ["a"], address: { city: "x" } });
    // @ts-expect-error tags holds strings
    Pg.Json.contains(users.profile, { tags: [1] });
    // @ts-expect-error containment does not exist for json, only jsonb
    Pg.Json.contains(users.text, { age: 1 });
    Pg.Json.hasKey(users.profile, "nickname");
    Pg.Json.hasKey(Json.get(users.profile, "tags"), "anything");
    // @ts-expect-error not a key of the profile
    Pg.Json.hasKey(users.profile, "nick");
    Pg.Json.merge(users.profile, { age: 1 });
    // @ts-expect-error age is a number
    Pg.Json.merge(users.profile, { age: "1" });
    // the portable functions work on json and on SQLite
    Json.get(users.text, "address", "city");
    Json.set(lite.doc, ["age"], 2);
    Sqlite.Json.patch(lite.doc, { address: { zip: null } });
    // @ts-expect-error city is required: a merge patch cannot remove it
    Sqlite.Json.patch(lite.doc, { address: { city: null } });
  });
};

type Rows<Q extends Effect.Effect<any, any, any>> = Effect.Success<Q>;

const get1 = () => Json.get(users.profile, "address", "city");
const get2 = () => Json.get(users.profile, "address", "zip");
const get3 = () => Json.get(users.profile, "tags", 0);
const get4 = () => Json.get(users.profile, "scores", "math");
const get5 = () => Json.get(users.profile, "pair", 1);
const get6 = () => Json.get(users.profile, "joined");
const get7 = () => Json.get(users.extra, "note");
const get8 = () => Json.get(users.profile, "address");
const get9 = () => Json.get(users.profile, "nickname");
