import * as Option from "effect/Option";
/**
 * Typed JSON functions (`Json` in core) on every database: path reads,
 * scalar extraction, updates, construction, aggregation and table-valued
 * sources. The same test runs against SQLite JSON1 and Postgres `jsonb`.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { assert, describe, expect } from "vite-plus/test";
import {
  asc,
  Client,
  Database,
  desc,
  eq,
  gt,
  isNotNull,
  Json,
  Table,
} from "@thomasfosterau/effect-orm";
import { type Env, type Harness, plain, setup, test as registerTest } from "../harness.ts";

const Pet = Schema.Struct({ kind: Schema.Literals(["cat", "dog"]), name: Schema.String });
const Profile = Schema.Struct({
  age: Schema.Finite,
  isActive: Schema.Boolean,
  address: Schema.Struct({ city: Schema.String, zip: Schema.optionalKey(Schema.String) }),
  tags: Schema.Array(Schema.String),
  scores: Schema.Record(Schema.String, Schema.Finite),
  pets: Schema.Array(Pet),
  nickname: Schema.optionalKey(Schema.String),
  joined: Schema.DateTimeUtcFromString,
});
type Profile = typeof Profile.Type;

const makeSchema = (h: Harness) => {
  const columns = h.columns;
  const people = Table.make("people", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
    profile: columns.json(Profile),
    extra: columns.json(Schema.Struct({ note: Schema.String })).nullable(),
  });
  const orders = Table.make("orders", {
    id: columns.integer().autoIncrement(),
    personId: columns.integer(),
    total: columns.real(),
  });
  return { people, orders, db: Database.make("json", { people, orders }) };
};

const ada: Profile = {
  age: 36,
  isActive: true,
  address: { city: "London", zip: "N1" },
  tags: ["math", "poetry"],
  scores: { math: 10, art: 7 },
  pets: [{ kind: "cat", name: "Tabby" }],
  nickname: "Countess",
  joined: DateTime.makeUnsafe("2020-01-02T03:04:05.000Z"),
};
const bob: Profile = {
  age: 25,
  isActive: false,
  address: { city: "Paris" },
  tags: [],
  scores: {},
  pets: [
    { kind: "dog", name: "Rex" },
    { kind: "cat", name: "Mia" },
  ],
  joined: DateTime.makeUnsafe("2021-06-07T08:09:10.000Z"),
};

export const json = (h: Harness) => {
  const schema = makeSchema(h);
  type Db = Client.Client<typeof schema.db>;

  const seed = (db: Db) =>
    Effect.gen(function* () {
      yield* db.insert(schema.people).values([
        { name: "Ada", profile: ada, extra: { note: "first" } },
        { name: "Bob", profile: bob },
      ]);
      yield* db.insert(schema.orders).values([
        { personId: 1, total: 10 },
        { personId: 1, total: 32.5 },
      ]);
    });

  const test = <A, E>(name: string, transform: (db: Db) => Effect.Effect<A, E, Env>) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        const db: Db = yield* setup(h, schema.db);
        yield* seed(db);
        return yield* transform(db);
      }),
    );

  const { people, orders } = schema;

  describe("json functions", () => {
    test("get reads typed values at a path, null when missing", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: people.name,
            city: Json.get(people.profile, "address", "city"),
            zip: Json.get(people.profile, "address", "zip"),
            address: Json.get(people.profile, "address"),
            firstTag: Json.get(people.profile, "tags", 0),
            firstPet: Json.get(people.profile, "pets", 0),
            math: Json.get(people.profile, "scores", "math"),
            joined: Json.get(people.profile, "joined"),
            note: Json.get(people.extra, "note"),
          })
          .from(people)
          .orderBy(people.id);
        expect(rows).toEqual([
          {
            name: "Ada",
            city: "London",
            zip: Option.some("N1"),
            address: { city: "London", zip: "N1" },
            firstTag: Option.some("math"),
            firstPet: Option.some({ kind: "cat", name: "Tabby" }),
            math: Option.some(10),
            joined: ada.joined,
            note: Option.some("first"),
          },
          {
            name: "Bob",
            city: "Paris",
            zip: Option.none(),
            address: { city: "Paris" },
            firstTag: Option.none(),
            firstPet: Option.some({ kind: "dog", name: "Rex" }),
            math: Option.none(),
            joined: bob.joined,
            note: Option.none(),
          },
        ]);
      }));

    test("value extracts scalars as SQL values to filter and sort on", (db) =>
      Effect.gen(function* () {
        const older = yield* db
          .select({ name: people.name, age: Json.value(people.profile, "age") })
          .from(people)
          .where(gt(Json.value(people.profile, "age"), 30));
        expect(older).toEqual([{ name: "Ada", age: 36 }]);

        const active = yield* db
          .select({ name: people.name, active: Json.value(people.profile, "isActive") })
          .from(people)
          .where(eq(Json.value(people.profile, "isActive"), false));
        expect(active).toEqual([{ name: "Bob", active: false }]);

        const byCity = yield* db
          .select({ city: Json.value(people.profile, "address", "city") })
          .from(people)
          .orderBy(desc(Json.value(people.profile, "address", "city")));
        expect(byCity.map((result) => result.city)).toEqual(["Paris", "London"]);

        const inLondon = yield* db
          .select({ name: people.name })
          .from(people)
          .where(eq(Json.get(people.profile, "address", "city"), "London"));
        expect(inLondon).toEqual([{ name: "Ada" }]);
      }));

    test("typeOf and arrayLength", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            address: Json.typeOf(people.profile, "address"),
            tags: Json.typeOf(people.profile, "tags"),
            age: Json.typeOf(people.profile, "age"),
            active: Json.typeOf(people.profile, "isActive"),
            city: Json.typeOf(people.profile, "address", "city"),
            missing: Json.typeOf(people.profile, "nickname"),
            pets: Json.arrayLength(people.profile, "pets"),
          })
          .from(people)
          .orderBy(people.id);
        expect(plain(rows)).toEqual([
          {
            address: "object",
            tags: "array",
            age: "number",
            active: "boolean",
            city: "string",
            missing: "string",
            pets: 1,
          },
          {
            address: "object",
            tags: "array",
            age: "number",
            active: "boolean",
            city: "string",
            missing: null,
            pets: 2,
          },
        ]);
      }));

    test("set, append and remove update a document in place", (db) =>
      Effect.gen(function* () {
        yield* db
          .update(people)
          .set({ profile: Json.set(people.profile, ["address", "city"], "Berlin") })
          .where(eq(people.name, "Bob"));
        yield* db
          .update(people)
          .set({ profile: Json.set(people.profile, ["scores", "chess"], 3) })
          .where(eq(people.name, "Bob"));
        yield* db
          .update(people)
          .set({ profile: Json.append(people.profile, ["tags"], "go") })
          .all();
        yield* db
          .update(people)
          .set({ profile: Json.append(people.profile, ["pets"], { kind: "dog", name: "Bo" }) })
          .where(eq(people.name, "Ada"));
        const [removed] = yield* db
          .update(people)
          .set({ profile: Json.remove(people.profile, "nickname") })
          .where(eq(people.name, "Ada"))
          .returning({ profile: people.profile });
        assert.isDefined(removed);
        expect(removed.profile.nickname).toBeUndefined();

        const rows = yield* db.select().from(people).orderBy(people.id);
        const { nickname: _, ...adaWithoutNickname } = ada;
        expect(rows.map((row) => row.profile)).toEqual([
          {
            ...adaWithoutNickname,
            tags: ["math", "poetry", "go"],
            pets: [...ada.pets, { kind: "dog", name: "Bo" }],
          },
          { ...bob, address: { city: "Berlin" }, scores: { chess: 3 }, tags: ["go"] },
        ]);
      }));

    test("set encodes the value with the schema at the path", (db) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2024-05-06T07:08:09.000Z");
        const [row] = yield* db
          .update(people)
          .set({ profile: Json.set(people.profile, ["joined"], at) })
          .where(eq(people.name, "Ada"))
          .returning({ joined: Json.get(people.profile, "joined") });
        expect(row).toEqual({ joined: at });
      }));

    test("object and agg build typed nested results", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: people.name,
            card: Json.object({
              id: people.id,
              city: Json.get(people.profile, "address", "city"),
              pets: Json.get(people.profile, "pets"),
            }),
            orders: Json.agg(Json.object({ id: orders.id, total: orders.total }), {
              orderBy: desc(orders.total),
              filter: isNotNull(orders.id),
            }),
          })
          .from(people)
          .leftJoin(orders, eq(orders.personId, people.id))
          .groupBy(people.id, people.name, people.profile)
          .orderBy(people.id);
        expect(rows).toEqual([
          {
            name: "Ada",
            card: { id: 1, city: "London", pets: ada.pets },
            orders: [
              { id: 2, total: 32.5 },
              { id: 1, total: 10 },
            ],
          },
          { name: "Bob", card: { id: 2, city: "Paris", pets: bob.pets }, orders: [] },
        ]);
      }));

    test("agg of scalars, objectAgg and array", (db) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            names: Json.agg(people.name, { orderBy: asc(people.name) }),
            ages: Json.objectAgg(people.name, Json.get(people.profile, "age")),
            pair: Json.array(people.name, people.id),
          })
          .from(people)
          .groupBy(people.id, people.name)
          .orderBy(people.id)
          .one();
        expect(row).toEqual({ names: ["Ada"], ages: { Ada: 36 }, pair: ["Ada", 1] });
      }));

    test("elements joins one row per array element", (db) =>
      Effect.gen(function* () {
        const pet = Json.elements(Json.get(people.profile, "pets"), "pet");
        const rows = yield* db
          .select({
            owner: people.name,
            index: pet.index,
            pet: pet.value,
            name: Json.value(pet.value, "name"),
          })
          .from(people)
          .crossJoin(pet)
          .where(eq(Json.value(pet.value, "kind"), "cat"))
          .orderBy(people.id, pet.index);
        expect(rows).toEqual([
          { owner: "Ada", index: 0, pet: { kind: "cat", name: "Tabby" }, name: "Tabby" },
          { owner: "Bob", index: 1, pet: { kind: "cat", name: "Mia" }, name: "Mia" },
        ]);

        const tag = Json.elements(Json.get(people.profile, "tags"), "tag");
        const tags = yield* db
          .select({ owner: people.name, tag: tag.value })
          .from(people)
          .crossJoin(tag)
          .orderBy(tag.index);
        expect(tags).toEqual([
          { owner: "Ada", tag: "math" },
          { owner: "Ada", tag: "poetry" },
        ]);
      }));

    test("entries joins one row per object key", (db) =>
      Effect.gen(function* () {
        const score = Json.entries(Json.get(people.profile, "scores"), "score");
        const rows = yield* db
          .select({ owner: people.name, subject: score.key, score: score.value })
          .from(people)
          .crossJoin(score)
          .orderBy(score.key);
        expect(rows).toEqual([
          { owner: "Ada", subject: "art", score: 7 },
          { owner: "Ada", subject: "math", score: 10 },
        ]);
      }));

    test("a literal compares as JSON", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: people.name })
          .from(people)
          .where(
            eq(Json.get(people.profile, "tags"), Json.literal(Schema.Array(Schema.String), [])),
          );
        expect(rows).toEqual([{ name: "Bob" }]);
      }));
  });
};
