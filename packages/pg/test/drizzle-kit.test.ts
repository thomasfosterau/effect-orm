import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  Constraint,
  Database,
  Dialect,
  eq,
  Index,
  SchemaObject,
  Snapshot,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column, DrizzleKit, PgSchema, Type } from "../src/index.ts";

// drizzle-kit 1.0 rows, as its snapshot.json files hold them.
const table = (name: string) => ({
  entityType: "tables",
  schema: "public",
  name,
  isRlsEnabled: false,
});
const column = (
  tableName: string,
  name: string,
  type: string,
  extra: Partial<{
    notNull: boolean;
    default: string;
    identity: unknown;
    typeSchema: string;
    generated: unknown;
  }> = {},
) => ({
  entityType: "columns",
  schema: "public",
  table: tableName,
  name,
  type,
  typeSchema: null,
  notNull: false,
  dimensions: 0,
  default: null,
  generated: null,
  identity: null,
  ...extra,
});
const pk = (tableName: string, columns: globalThis.Array<string>) => ({
  entityType: "pks",
  schema: "public",
  table: tableName,
  name: `${tableName}_pkey`,
  columns,
  nameExplicit: false,
});
const index = (tableName: string, name: string, columns: globalThis.Array<string>, extra = {}) => ({
  entityType: "indexes",
  schema: "public",
  table: tableName,
  name,
  nameExplicit: true,
  columns: columns.map((value) => ({
    value,
    isExpression: false,
    asc: true,
    nullsFirst: false,
    opclass: null,
  })),
  isUnique: false,
  where: null,
  with: "",
  method: "btree",
  ...extra,
});
const key = (entityType: string, ...identity: globalThis.Array<string>) =>
  `${entityType}\0${Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(["public", ...identity])}`;

const identity = { name: "users_id_seq", type: "byDefault" };

const base = {
  version: "9",
  dialect: "postgres",
  type: "base",
  id: "a",
  prevIds: ["00000000-0000-0000-0000-000000000000"],
  footprints: [],
  ddl: [
    table("users"),
    column("users", "id", "integer", { notNull: true, identity }),
    column("users", "name", "text", { notNull: true }),
    column("users", "nickname", "varchar(20)"),
    pk("users", ["id"]),
  ],
};
const diff = (
  id: string,
  prevIds: globalThis.Array<string>,
  deltas: globalThis.Array<unknown>,
) => ({
  version: "10",
  dialect: "postgres",
  type: "diff",
  id,
  prevIds,
  footprints: [],
  deltas,
});

// Two branches off `a`, merged by `d`.
const files: globalThis.Array<DrizzleKit.SnapshotFile> = [
  { folder: "20260101000000_init", snapshot: base },
  {
    folder: "20260102000000_active",
    snapshot: diff(
      "b",
      ["a"],
      [
        {
          op: "create",
          row: column("users", "active", "boolean", { notNull: true, default: "true" }),
        },
        { op: "alter", key: key("columns", "users", "nickname"), set: { notNull: false } },
      ],
    ),
  },
  {
    folder: "20260103000000_index",
    snapshot: diff(
      "c",
      ["a"],
      [
        { op: "create", row: index("users", "users_name_idx", ["name"]) },
        { op: "rename", key: key("columns", "users", "nickname"), set: { name: "handle" } },
      ],
    ),
  },
  { folder: "20260104000000_merge", snapshot: diff("d", ["b", "c"], []) },
];

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  handle: Column.varchar(20).nullable(),
  active: Column.boolean().default(true),
});
const declared = (database: Database.AnyDatabase) =>
  Snapshot.fromDatabase(database, Dialect.postgres);
const app = Database.make("app", {
  users,
  usersByName: Index.make("users_name_idx", users, [users.name]),
});

// Two branches off `a` that each added a migration, both merged.
const branches = (
  left: globalThis.Array<unknown>,
  right: globalThis.Array<unknown>,
): globalThis.Array<DrizzleKit.SnapshotFile> => [
  { folder: "20260101000000_init", snapshot: base },
  { folder: "20260102000000_left", snapshot: diff("b", ["a"], left) },
  { folder: "20260103000000_right", snapshot: diff("c", ["a"], right) },
];
const addActive = { op: "create", row: column("users", "active", "boolean") };
const addIndex = { op: "create", row: index("users", "users_name_idx", ["name"]) };

describe("DrizzleKit.reconstruct", () => {
  it("replays deltas over the base, merging both parents of a merge", () => {
    const state = DrizzleKit.reconstruct(files);
    expect(state.id).toBe("d");
    const columns = state.rows.flatMap((row) =>
      row.entityType === "columns" && Predicate.isString(row.name) ? [row.name] : [],
    );
    expect(Array.sort(columns, Order.String)).toEqual(["active", "handle", "id", "name"]);
    expect(state.rows.some((row) => row.name === "users_name_idx")).toBe(true);
  });

  it("replays unmerged heads that changed different things, as drizzle-kit applies them", () => {
    const state = DrizzleKit.reconstruct(branches([addActive], [addIndex]));
    // The id the next migration continues from.
    expect(state.id).toBe("c");
    expect(
      state.rows.filter((row) => row.name === "active" || row.name === "users_name_idx"),
    ).toEqual([addIndex.row, addActive.row]);
    // A later migration on one branch only.
    const longer = [
      ...branches([addActive], [addIndex]),
      {
        folder: "20260104000000_left2",
        snapshot: diff(
          "d",
          ["b"],
          [{ op: "alter", key: key("columns", "users", "active"), set: { notNull: true } }],
        ),
      },
    ];
    expect(DrizzleKit.reconstruct(longer).rows).toContainEqual({ ...addActive.row, notNull: true });
  });

  it("replays unmerged heads whose snapshots hold every entity", () => {
    const whole = (id: string, ...added: ReadonlyArray<unknown>) => ({
      ...base,
      id,
      prevIds: ["a"],
      ddl: [...base.ddl, ...added],
    });
    const state = DrizzleKit.reconstruct([
      { folder: "20260101000000_init", snapshot: base },
      { folder: "20260102000000_left", snapshot: whole("b", addActive.row) },
      { folder: "20260103000000_right", snapshot: whole("c", addIndex.row) },
    ]);
    expect(state.rows).toHaveLength(base.ddl.length + 2);
    expect(state.rows).toContainEqual(addActive.row);
  });

  it("names what unmerged heads both changed", () => {
    const nickname = key("columns", "users", "nickname");
    const alter = (set: { readonly notNull?: boolean; readonly default?: string }) => ({
      op: "alter",
      key: nickname,
      set,
    });
    expect(() =>
      DrizzleKit.reconstruct(branches([alter({ notNull: false })], [alter({ default: "'x'" })])),
    ).toThrow(/20260102000000_left, 20260103000000_right.* columns public\.users\.nickname\./);
    // Dropping a column can take the other branch's index on it along.
    expect(() =>
      DrizzleKit.reconstruct(branches([{ op: "drop", key: nickname }], [addIndex])),
    ).toThrow(/columns public\.users\.nickname and indexes public\.users_name_idx/);
  });

  it("refuses unmerged heads, missing parents and pre-1.0 folders", () => {
    expect(() => DrizzleKit.reconstruct(files.slice(0, 3))).toThrow(/2 heads/);
    expect(() =>
      DrizzleKit.reconstruct([Array.getUnsafe(files, 0), Array.getUnsafe(files, 3)]),
    ).toThrow(/parent b .* missing/);
    expect(() =>
      DrizzleKit.reconstruct([
        {
          folder: "0000_old",
          snapshot: { id: "x", dialect: "postgres", version: "7", tables: {} },
        },
      ]),
    ).toThrow(/before drizzle-kit 1.0/);
  });

  it("refuses two migrations creating different entities under one name", () => {
    const clash = diff("b", ["a"], [{ op: "create", row: column("users", "name", "integer") }]);
    expect(() =>
      DrizzleKit.reconstruct([
        Array.getUnsafe(files, 0),
        { folder: "20260102000000_x", snapshot: clash },
      ]),
    ).toThrow(/creates columns .* already exists/);
  });
});

describe("DrizzleKit.compare", () => {
  it("finds no differences when the declaration matches", () => {
    const result = DrizzleKit.compare(declared(app), DrizzleKit.reconstruct(files));
    expect(result).toEqual({ differences: [], unchecked: [] });
  });

  it("reports each difference on its own line", () => {
    const other = Table.make("users", {
      id: Column.integer().autoIncrement(),
      name: Column.text().nullable(),
      handle: Column.text().nullable(),
      active: Column.boolean().default(false),
      email: Column.text().unique(),
    });
    const result = DrizzleKit.compare(
      declared(
        Database.make("app", { users: other, posts: Table.make("posts", { id: Column.uuid() }) }),
      ),
      DrizzleKit.reconstruct(files),
    );
    expect(result.differences).toEqual([
      "column users.name: declared text, but the database has text not null",
      "column users.handle: declared text, but the database has character varying(20)",
      "column users.active: declared boolean not null default false, but the database has boolean not null default true",
      "column users.email: declared, but not in the database",
      "table posts: declared, but not in the database",
      "unique users(email): declared, but not in the database",
      "index users_name_idx: in the database (on users name), but not declared",
    ]);
  });

  it("compares schemas, generated columns, checks and index methods", () => {
    const state: DrizzleKit.State = {
      id: "x",
      rows: [
        ...base.ddl,
        column("users", "search", "tsvector", {
          generated: { type: "stored", as: "to_tsvector('english', name)" },
        }),
        {
          entityType: "checks",
          schema: "public",
          table: "users",
          name: "users_name_check",
          value: "name <> ''",
        },
        index("users", "users_search_idx", ["search"], { method: "gin" }),
        {
          ...index("users", "users_name_desc_idx", ["name"]),
          columns: [
            { value: "name", isExpression: false, asc: false, nullsFirst: false, opclass: null },
          ],
        },
        {
          ...index("users", "users_name_trgm_idx", [], { method: "gin" }),
          columns: [
            {
              value: `"name" gin_trgm_ops`,
              isExpression: true,
              asc: true,
              nullsFirst: false,
              opclass: null,
            },
          ],
        },
        { entityType: "schemas", name: "core" },
        { ...table("audit"), schema: "core" },
        { ...column("audit", "id", "uuid", { notNull: true }), schema: "core" },
        { entityType: "sequences", schema: "public", name: "counter" },
      ],
    };
    const core = PgSchema.make("core");
    const audit = core.table("audit", { id: Column.uuid() });
    const users2 = Table.make(
      "users",
      {
        id: Column.integer().autoIncrement(),
        name: Column.text(),
        nickname: Column.varchar(20),
        search: Column.custom("tsvector", Schema.String)
          .nullable()
          .generatedAlwaysAs("to_tsvector('english', name)"),
      },
      (target) => [Constraint.check("users_name_check", sql`${target.name} <> ''`)],
    );
    const result = DrizzleKit.compare(
      declared(
        Database.make("app", {
          users: users2,
          audit,
          search: Index.make("users_search_idx", users2, [users2.search], { using: "gin" }),
          trgm: Index.make(
            "users_name_trgm_idx",
            users2,
            [Index.key(users2.name).op("gin_trgm_ops")],
            {
              using: "gin",
            },
          ),
          byName: Index.make("users_name_desc_idx", users2, [Index.key(users2.name).desc()]),
          mood: Type.enum("mood", ["a"]),
        }),
      ),
      state,
    );
    expect(result.differences).toEqual([
      "column users.nickname: declared character varying(20) not null, but the database has character varying(20)",
      "index users_name_desc_idx: declared on users name desc, but the database has on users name desc nulls last",
      "enum mood: declared, but not in the database",
    ]);
    expect(result.unchecked).toEqual([
      "sequence counter: not modelled",
      "checks (users_name_check): expressions are not compared",
      "generated columns (users.search): expressions are not compared",
    ]);
  });
});

describe("DrizzleKit.compare over what Postgres stores", () => {
  it("ignores the casts Postgres adds, and a raw object's own check", () => {
    const state: DrizzleKit.State = {
      id: "x",
      rows: [
        { entityType: "schemas", name: "core" },
        { entityType: "enums", schema: "core", name: "mood", values: ["a", "b"] },
        { ...table("users"), schema: "core" },
        {
          ...column("users", "mood", "mood", {
            notNull: true,
            typeSchema: "core",
            default: "'a'::core.mood",
          }),
          schema: "core",
        },
        {
          ...index("users", "users_a_idx", ["mood"], { where: "(mood = 'a'::core.mood)" }),
          schema: "core",
        },
        {
          entityType: "checks",
          schema: "core",
          table: "users",
          name: "users_mood_set",
          value: "mood IS NOT NULL",
        },
      ],
    };
    const core = PgSchema.make("core");
    const mood = core.enum("mood", ["a", "b"]);
    const coreUsers = core.table("users", { mood: Column.enumOf(mood).default("a") });
    const result = DrizzleKit.compare(
      declared(
        Database.make("app", {
          mood,
          users: coreUsers,
          byA: Index.make("users_a_idx", coreUsers, [coreUsers.mood], {
            where: eq(coreUsers.mood, "a"),
          }),
          check: SchemaObject.raw("users_mood_set", {
            create: `ALTER TABLE core.users ADD CONSTRAINT users_mood_set CHECK (mood IS NOT NULL)`,
            drop: `ALTER TABLE core.users DROP CONSTRAINT users_mood_set`,
          }),
        }),
      ),
      state,
    );
    expect(result.differences).toEqual([]);
  });
});

describe("DrizzleKit normalization", () => {
  it("spells types and defaults one way", () => {
    expect(DrizzleKit.normalizeType("VARCHAR( 8 )")).toBe("character varying(8)");
    expect(DrizzleKit.normalizeType("timestamptz")).toBe("timestamp with time zone");
    expect(DrizzleKit.normalizeType("int4[]")).toBe("integer[]");
    expect(DrizzleKit.normalizeType(`"mood"`)).toBe("mood");
    expect(DrizzleKit.normalizeDefault("TRUE")).toBe("true");
    expect(DrizzleKit.normalizeDefault("'a'::text")).toBe("'a'");
    expect(DrizzleKit.normalizeDefault("('{}'::jsonb)")).toBe("'{}'");
    expect(DrizzleKit.normalizeDefault("'0.50'")).toBe("0.5");
    expect(DrizzleKit.normalizeDefault("NOW()")).toBe("now()");
    expect(DrizzleKit.normalizeDefault("'public'::core.content_visibility")).toBe("'public'");
    expect(DrizzleKit.normalizeDefault(`'a'::"Core"."Mood"`)).toBe("'a'");
  });
});

describe("DrizzleKit views", () => {
  it("compares views by name, and says their bodies are not compared", () => {
    const active = View.make("active_users", (queryBuilders) =>
      queryBuilders.select({ id: users.id }).from(users).where(eq(users.active, true)),
    );
    const state = DrizzleKit.reconstruct(files);
    const withView: DrizzleKit.State = {
      ...state,
      rows: [
        ...state.rows,
        {
          entityType: "views",
          schema: "public",
          name: "active_users",
          definition: "select 1",
          materialized: false,
        },
      ],
    };
    const result = DrizzleKit.compare(
      declared(Database.make("app", { ...app.objects, active })),
      withView,
    );
    expect(result).toEqual({
      differences: [],
      unchecked: ["views (active_users): bodies are not compared"],
    });
  });
});
