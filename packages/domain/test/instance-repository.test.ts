/** Runs on PGlite, and on a real Postgres too where `POSTGRES_URL` names one. */
import { PgClient } from "@effect/sql-pg";
import { PgliteClient } from "@effect/sql-pglite";
import { it } from "@effect/vitest";
import type { ConfigError } from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import {
  Aggregate,
  Archive,
  Audit,
  Decision,
  History,
  Locale,
  OpenStatement,
  SqlOutbox,
  SqlTransaction,
  Tenancy,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import { Client, Constraint, Database, eq, sql as expr, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import { InstanceRepository, OntologyTree, VersionTree } from "../src/index.ts";
import {
  Count,
  Expand,
  Page,
  Pages,
  Retitle,
  State,
  TooShort,
  Translate,
  Write,
} from "./fixtures/pages.ts";

const pages = OntologyTree.make(Pages, {
  tables: {
    levels: {
      Article: {
        constraints: () => [Constraint.check("words_positive", expr`words > 0`.as(Schema.Boolean))],
      },
    },
  },
});
const { tree, leaves } = pages;
const views = OntologyTree.views(pages);
const app = Database.make("app", VersionTree.group(pages.tables, views));
class Db extends Client.Service<Db>()("test/Db", [app]) {}

const ports = Layer.mergeAll(
  SqlTransaction.layer,
  SqlOutbox.layer(),
  InstanceRepository.layer(Pages, { ...pages, client: Db }),
).pipe(Layer.provideMerge(Db.layerFromEnv));

const ID = "0190a5e2-7c1f-7000-8000-000000000001";
const OTHER = "0190a5e2-7c1f-7000-8000-000000000002";
const MISSING = "0190a5e2-7c1f-7000-8000-0000000000ff";
const tag = (value: string) => Locale.Tag.make(value);

const execute = (command: Aggregate.CommandOf<typeof Pages>, id = ID) =>
  Transaction.atomically(Aggregate.execute(Pages, id, command));
const load = (id = ID) =>
  Transaction.atomically(Pages.Repository.use((repository) => repository.load(id)));
const loaded = (id = ID) => Effect.flatMap(load(id), Effect.fromOption);
const entries = (window: History.Window = { limit: 10 }, id = ID) =>
  Transaction.atomically(Pages.History.use((history) => history.entries(id, window)));
const at = (version: bigint, id = ID) =>
  Transaction.atomically(Pages.History.use((history) => history.at(id, version)));

const write = new Write({ title: "Tea", slug: "tea", standfirst: "On leaves" });
const expand = new Expand({ words: 900, kicker: "Essay" });

const url = process.env["POSTGRES_URL"];
const schema = `instances_${process.pid}_${Date.now().toString(36)}`;

interface Driver {
  readonly name: string;
  readonly client: Layer.Layer<SqlClient.SqlClient, SqlError | ConfigError>;
  /** Makes the place the tables go, where the database outlives the test. */
  readonly fresh: Effect.Effect<unknown, SqlError, SqlClient.SqlClient | Scope.Scope>;
  readonly skip: boolean;
}

const drivers: ReadonlyArray<Driver> = [
  { name: "PGlite", client: PgliteClient.layer(), fresh: Effect.void, skip: false },
  {
    name: "Postgres",
    client: PgClient.layer({
      url: Redacted.make(url ?? ""),
      startupParameters: { search_path: schema },
    }),
    fresh: Effect.acquireRelease(
      SqlClient.SqlClient.use((sql) => sql.unsafe(`CREATE SCHEMA "${schema}"`)),
      () =>
        SqlClient.SqlClient.use((sql) =>
          Effect.ignore(sql.unsafe(`DROP SCHEMA "${schema}" CASCADE`)),
        ),
    ),
    skip: url === undefined,
  },
];

describe.each(drivers)("InstanceRepository on $name", ({ client, fresh, skip }) => {
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof ports> | SqlClient.SqlClient>,
  ) =>
    Effect.gen(function* () {
      yield* fresh;
      yield* Migrator.apply(app);
      yield* SqlOutbox.createTable();
      return yield* effect.pipe(Effect.provide(ports), Tenancy.withTenant("acme"));
    }).pipe(Effect.scoped, Effect.provide(client));

  it.effect.skipIf(skip)("stores a type's declared fields, absent ones included", () =>
    run(
      Effect.gen(function* () {
        yield* execute(new Write({ title: "Tea", slug: "tea" })).pipe(Audit.withActor("ada"));
        const { state, version } = yield* loaded();
        expect(version).toBe(0n);
        expect(state).toMatchObject({
          type: "Page",
          statements: [],
          fields: {
            title: "Tea",
            slug: "tea",
            tags: ["new"],
            tenantId: "acme",
            createdBy: Option.some("ada"),
            archivedAt: Option.none(),
          },
        });
        expect(state.fields).not.toHaveProperty("standfirst");
        expect(yield* load(MISSING)).toEqual(Option.none());
        expect(yield* load("not-a-uuid")).toEqual(Option.none());
      }),
    ),
  );

  it.effect.skipIf(skip)("keeps open statements with the version that carried them", () =>
    run(
      Effect.gen(function* () {
        yield* execute(write);
        const statements = [
          OpenStatement.make("https://schema.org/about", OpenStatement.reference("urn:tea")),
          OpenStatement.make("https://schema.org/note", OpenStatement.literal("strong")),
        ];
        yield* execute(new State({ statements }));
        yield* execute(new State({ statements: [] }));
        expect((yield* loaded()).state.statements).toEqual([]);
        expect(Option.map(yield* at(1n), ({ state }) => state.statements)).toEqual(
          Option.some(statements),
        );
      }),
    ),
  );

  it.effect.skipIf(skip)(
    "refines an instance in place, and reads its past as the type it was",
    () =>
      run(
        Effect.gen(function* () {
          yield* execute(write);
          yield* execute(new Retitle({ title: "Green tea" }));
          expect((yield* execute(expand)).version).toBe(2n);
          yield* execute(new Count({ words: 950 }));
          const { state, version } = yield* loaded();
          expect(version).toBe(3n);
          expect(state).toMatchObject({
            type: "Article",
            fields: { title: "Green tea", slug: "tea", words: 950, kicker: "Essay" },
          });
          const first = yield* Effect.flatMap(at(0n), Effect.fromOption);
          expect(first.state).toMatchObject({
            type: "Page",
            fields: { title: "Tea", slug: "tea" },
          });
          expect(first.state.fields).not.toHaveProperty("words");
          expect(first.change.action).toBe("create");
          expect(Option.map(yield* at(2n), (past) => past.state.type)).toEqual(
            Option.some("Article"),
          );
          expect((yield* entries()).map((entry) => entry.version)).toEqual([3n, 2n, 1n, 0n]);
          expect(yield* at(9n)).toEqual(Option.none());
        }),
      ),
  );

  it.effect.skipIf(skip)("refuses a save over a moved head or a taken id (AGG-001)", () =>
    run(
      Effect.gen(function* () {
        yield* execute(write);
        const { state } = yield* loaded();
        yield* execute(new Retitle({ title: "Green tea" }));
        const save = (expected: Option.Option<bigint>, id = ID) =>
          Transaction.atomically(
            Pages.Repository.use((repository) =>
              repository.save({
                id,
                expected,
                state,
                change: {
                  action: "update",
                  at: DateTime.makeUnsafe(0),
                  actor: Option.none(),
                  details: History.noDetails,
                },
              }),
            ),
          );
        expect(yield* Effect.flip(save(Option.some(0n)))).toMatchObject({
          _tag: "VersionConflict",
        });
        expect(yield* Effect.flip(save(Option.none()))).toMatchObject({ _tag: "VersionConflict" });
        expect(yield* Effect.flip(save(Option.some(0n), MISSING))).toMatchObject({
          _tag: "VersionConflict",
        });
        expect(yield* Effect.flip(execute(write))).toMatchObject({
          _tag: "AggregateAlreadyExists",
        });
        expect((yield* loaded()).version).toBe(1n);
      }),
    ),
  );

  it.effect.skipIf(skip)(
    "turns a named constraint into its rejection and writes nothing (AGG-003)",
    () =>
      run(
        Effect.gen(function* () {
          yield* execute(write);
          const refused = yield* Effect.flip(execute(new Expand({ words: 0, kicker: "Essay" })));
          expect(refused).toBeInstanceOf(TooShort);
          expect(yield* loaded()).toMatchObject({ version: 0n, state: { type: "Page" } });
        }),
      ),
  );

  it.effect.skipIf(skip)("keeps one tenant's instances and history from another (TENANT-001)", () =>
    run(
      Effect.gen(function* () {
        yield* execute(write);
        const elsewhere = Tenancy.withTenant("globex");
        const denied = { _tag: "CrossTenantAccess" };
        expect(yield* Effect.flip(load().pipe(elsewhere))).toMatchObject(denied);
        expect(yield* Effect.flip(entries().pipe(elsewhere))).toMatchObject(denied);
        expect(yield* Effect.flip(at(0n).pipe(elsewhere))).toMatchObject(denied);
      }),
    ),
  );

  it.effect.skipIf(skip)(
    "says what each version did, newest first, a page at a time (HISTORY-001)",
    () =>
      run(
        Effect.gen(function* () {
          yield* execute(write).pipe(Audit.withActor("ada"));
          yield* TestClock.adjust("1 day");
          yield* execute(new Retitle({ title: "Green tea" })).pipe(
            History.withDetails({ note: "Clearer", minor: true, proposedBy: "grace" }),
          );
          yield* execute(new Archive.Archive());
          expect((yield* loaded()).state.fields.archivedAt).toEqual(
            Option.some(DateTime.makeUnsafe(86_400_000)),
          );
          yield* execute(new Archive.Restore());
          const all = yield* entries();
          expect(all.map(({ version, change }) => [version, change.action])).toEqual([
            [3n, "restore"],
            [2n, "archive"],
            [1n, "update"],
            [0n, "create"],
          ]);
          expect(all[3]?.change).toEqual({
            action: "create",
            at: DateTime.makeUnsafe(0),
            actor: Option.some("ada"),
            details: History.noDetails,
          });
          expect(all[2]?.change).toEqual({
            action: "update",
            at: DateTime.makeUnsafe(86_400_000),
            actor: Option.none(),
            details: {
              note: Option.some("Clearer"),
              minor: true,
              proposedBy: Option.some("grace"),
            },
          });
          // The page's last entry is told from the version before it, which it leaves out.
          const page = yield* entries({ before: 4n, limit: 1 });
          expect(page.map(({ change }) => change.action)).toEqual(["restore"]);
          expect(yield* entries({ limit: 0 })).toEqual([]);
          expect(yield* entries({ limit: 5 }, MISSING)).toEqual([]);
        }),
      ),
  );

  it.effect.skipIf(skip)("reverts to a past version as a new one", () =>
    run(
      Effect.gen(function* () {
        yield* execute(write);
        yield* execute(new Retitle({ title: "Green tea" }));
        const reverted = yield* Transaction.atomically(
          Aggregate.revert(Pages, ID, {
            version: 0n,
            expected: 1n,
            decide: (current, past) =>
              Effect.map(History.reapply(Pages, current, past), (next) => Decision.accept(next)),
          }),
        );
        expect(reverted.version).toBe(2n);
        expect((yield* loaded()).state.fields.title).toBe("Tea");
      }),
    ),
  );

  it.effect.skipIf(skip)("stores each locale's text with its lineage, by version", () =>
    run(
      Effect.gen(function* () {
        yield* execute(write);
        expect((yield* loaded()).state.localisation).toBeUndefined();
        yield* execute(new Translate({ locale: tag("en"), title: "Tea" }));
        yield* execute(new Translate({ locale: tag("fr"), title: "Thé", from: tag("en") }));
        const expected = {
          base: "en",
          revision: 0,
          facets: {
            fr: {
              fields: { title: "Thé" },
              revision: 0,
              lineage: Option.some({ source: "en", sourceRevision: 0, method: "human" }),
            },
          },
        };
        expect((yield* loaded()).state.localisation).toEqual(expected);
        yield* execute(new Retitle({ title: "Green tea" }));
        yield* execute(expand);
        const { state } = yield* loaded();
        expect(state.type).toBe("Article");
        expect(state.localisation).toEqual(expected);
        expect(Option.map(yield* at(1n), (past) => past.state.localisation?.facets)).toEqual(
          Option.some({}),
        );
      }),
    ),
  );

  it.effect.skipIf(skip)("tells a field a locale holds empty from one it lacks", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* execute(write);
        yield* execute(new Translate({ locale: tag("en"), title: "Tea" }));
        yield* execute(new Translate({ locale: tag("fr"), title: "Thé", summary: Option.none() }));
        yield* execute(new Translate({ locale: tag("de"), title: "Tee" }));
        const summaries = Effect.map(loaded(), ({ state }) =>
          ["fr", "de"].map((locale) => Locale.resolve(state, [locale]).fields.summary),
        );
        expect(yield* summaries).toEqual([Option.none(), Option.some("In short")]);
        // Rows written before the column existed read as they did.
        yield* sql`UPDATE page_locale SET locale_fields = NULL`;
        expect(yield* summaries).toEqual([Option.some("In short"), Option.some("In short")]);
      }),
    ),
  );

  it.effect.skipIf(skip)("reads each type's current instances from its typed view", () =>
    run(
      Effect.gen(function* () {
        const db = yield* Db;
        yield* execute(write);
        yield* TestClock.adjust("1 day");
        yield* execute(expand);
        yield* execute(new Translate({ locale: tag("en"), title: "Tea" }));
        yield* execute(new Translate({ locale: tag("fr"), title: "Thé" }));
        yield* execute(new Write({ title: "Milk", slug: "milk" }), OTHER);
        const rows = yield* db.select().from(views.leaves.Page).orderBy(views.leaves.Page.title);
        expect(rows).toMatchObject([
          { id: OTHER, title: "Milk", standfirst: Option.none(), version: 0n },
          {
            id: ID,
            title: "Tea",
            standfirst: Option.some("On leaves"),
            summary: Option.some("In short"),
            tags: ["new"],
            version: 3n,
            openStatements: Option.none(),
            createdAt: DateTime.makeUnsafe(0),
          },
        ]);
        expectTypeOf<(typeof rows)[number]["title"]>().toEqualTypeOf<string>();
        expectTypeOf<(typeof rows)[number]["standfirst"]>().toEqualTypeOf<Option.Option<string>>();
        expectTypeOf<(typeof rows)[number]["summary"]>().toEqualTypeOf<Option.Option<string>>();
        expectTypeOf<(typeof rows)[number]["createdAt"]>().toEqualTypeOf<DateTime.Utc>();
        // @ts-expect-error a page has no words
        expect(rows[0]?.words).toBeUndefined();

        const { Article } = views.leaves;
        expect(yield* db.select({ id: Article.id, words: Article.words }).from(Article)).toEqual([
          { id: ID, words: 900 },
        ]);
        const { Article: Localised } = views.keyed;
        const french = yield* db
          .select({ title: Localised.titleInLocale, words: Localised.words })
          .from(Localised)
          .where(eq(Localised.locale, "fr"));
        expect(french).toEqual([{ title: Option.some("Thé"), words: 900 }]);
      }),
    ),
  );

  it.effect.skipIf(skip)("reads a row its type no longer accepts as StoredStateInvalid", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* execute(write);
        yield* execute(write, OTHER);
        yield* sql.unsafe(`UPDATE page_version SET tags = '[3]' WHERE id = '${ID}'`);
        yield* sql.unsafe(`UPDATE page_version SET open_statements = '{}' WHERE id = '${OTHER}'`);
        const refusals = yield* Effect.forEach([ID, OTHER], (id) => Effect.flip(load(id)), {
          concurrency: 1,
        });
        const invalid = { _tag: "StoredStateInvalid", aggregate: "Page" };
        expect(refusals).toMatchObject([
          { ...invalid, id: ID },
          { ...invalid, id: OTHER },
        ]);
      }),
    ),
  );
});

const layerOf = <S>(of: VersionTree.Tree<S>, stored: VersionTree.AnyTables) =>
  InstanceRepository.layer(Pages, { tree: of, tables: stored, leaves, client: Db });

describe("InstanceRepository.layer", () => {
  it("throws for a field, a type or a detail the tables have no place for", () => {
    const small = VersionTree.define({ page: { leaf: { title: Column.text() } } });
    const smallTables = VersionTree.tables(small);
    const bare = VersionTree.tables(tree);
    const details = VersionTree.tables(small, {
      root: { versionColumns: OntologyTree.detailColumns() },
    });
    expect(() => layerOf(small, smallTables)).toThrow(/"note" column/u);
    expect(() => layerOf(tree, bare)).toThrow(/"note" column/u);
    expect(() => layerOf(small, details)).toThrow(/field "standfirst"/u);
  });
});

const versionColumn = ({ tables: { levels } }: OntologyTree.Derived, type: string, field: string) =>
  Option.map(Record.get(levels, type), ({ version }) => VersionTree.columnOf(version, field));

describe("OntologyTree.make", () => {
  const Thing = Type.make("Thing", { fields: { name: Schema.String } });
  const Book = Type.make("Book", { supertypes: [Thing], fields: { isbn: Schema.String } });
  const Recording = Type.make("Recording", {
    supertypes: [Thing],
    fields: { minutes: Schema.Int },
  });
  const Audiobook = Type.make("Audiobook", { supertypes: [Book, Recording] });
  const diamond = { root: Thing, members: [Thing, Book, Recording, Audiobook] };

  it("puts a type under one supertype, with the fields the others bring", () => {
    const derived = OntologyTree.make(diamond, { parents: { Audiobook: "Recording" } });
    expect(derived.tree.level("audiobook").ancestors).toEqual(["thing", "recording"]);
    expect(Option.isSome(versionColumn(derived, "audiobook", "isbn"))).toBe(true);
    expect(OntologyTree.make(diamond).tree.level("audiobook").ancestors).toEqual(["thing", "book"]);
    expect(() => OntologyTree.make(diamond, { parents: { Audiobook: "Page" } })).toThrow(
      /not a supertype/u,
    );
  });

  it("refuses two types whose tables would share a name", () => {
    const camel = Type.make("BlogPost", { fields: {} });
    const snake = Type.make("Blog_post", { supertypes: [camel] });
    expect(() => OntologyTree.make({ root: camel, members: [camel, snake] })).toThrow(
      /one name in snake_case/u,
    );
  });

  it("types a view's name as its type's leaf", () => {
    const post = Type.make("HTMLPage2Go", { fields: { title: Schema.String } });
    const named = OntologyTree.views(
      OntologyTree.make(
        { root: post, members: [post] },
        { tables: { root: { pointers: ["live"] } } },
      ),
      {
        pointers: { live: ["HTMLPage2Go"] },
        names: { html_page2_go_live_view: "live_page" },
      },
    );
    const view = named.leaves.HTMLPage2Go;
    expect(Table.getName(view)).toBe("html_page2_go_view");
    expectTypeOf<Table.Name<typeof view>>().toEqualTypeOf<"html_page2_go_view">();
    const live = named.pointers.live.leaves.HTMLPage2Go;
    expect(Table.getName(live)).toBe("live_page");
    expectTypeOf<Table.Name<typeof live>>().toEqualTypeOf<"live_page">();
    expectTypeOf<Table.Select<typeof live>["liveAt"]>().toEqualTypeOf<DateTime.Utc>();
    expectTypeOf(named.keyed).toEqualTypeOf<{}>();
  });

  it("takes a column in place of an inferred one", () => {
    const derived = OntologyTree.make(
      { root: Page, members: [Page] },
      { columns: { Page: { title: Column.varchar(80).named("headline") } } },
    );
    const title = Option.map(versionColumn(derived, "page", "title"), ({ config }) => [
      config.name,
      config.sqlType,
    ]);
    expect(title).toEqual(Option.some(["headline", "varchar(80)"]));
  });
});
