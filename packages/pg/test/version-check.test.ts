import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Database, Index, sql, Table } from "@thomasfosterau/effect-orm";
import * as VersionCheck from "@thomasfosterau/effect-orm/VersionCheck";
import { Column, Migrator, Type } from "../src/index.ts";

const check = (base: Database.AnyDatabase, database: Database.AnyDatabase) =>
  VersionCheck.check({ renderer: Migrator.dialect.renderer, base, database });

const problems = (base: Database.AnyDatabase, database: Database.AnyDatabase) =>
  Effect.map(check(base, database), (report) => report.problems);

const id = Column.integer().primaryKey();
const users1 = Table.make("users", { id, name: Column.text(), code: Column.text() });
const users2 = Table.make("users", { id, name: Column.text() });
const posts = Table.make("posts", { id, title: Column.text() });
const tags = Table.make("tags", { id, label: Column.text() });

const first = Database.make("app", { users: users1, posts });
const dropCode = Database.add("drop-code", { users: users2 }, { drops: ["users.code"] });
const addTags = Database.add("add-tags", { tags });
/** `trunk`, with one version merged. */
const trunk = first.pipe(dropCode);

const notes = (values: readonly [string, ...Array<string>]) =>
  Table.make("notes", { id, mood: Column.enumOf(Type.enum("mood", values)) });

describe("VersionCheck", () => {
  it.effect("passes the base itself, and versions added after its own", () =>
    Effect.gen(function* () {
      expect(yield* check(trunk, trunk)).toEqual({ problems: [], changes: [] });
      const report = yield* check(first, trunk.pipe(addTags));
      expect(report).toMatchObject({
        problems: [],
        changes: [
          {
            version: Option.some("drop-code"),
            statements: ['ALTER TABLE "users" DROP COLUMN "code"'],
            accepted: ["drop column users.code"],
            breaking: ["drop column users.code"],
          },
          { version: Option.some("add-tags"), accepted: [], breaking: [] },
        ],
      });
    }),
  );

  it.effect("a new version has to declare what it loses", () =>
    Effect.gen(function* () {
      expect(yield* problems(first, first.pipe(Database.add("quiet", { users: users2 })))).toEqual([
        expect.stringContaining('version "quiet" would drop column users.code'),
      ]);
    }),
  );

  it.effect("a latest definition can change without a version, unless that loses data", () =>
    Effect.gen(function* () {
      // `posts` is declared before the version, but no version has replaced it.
      const posts2 = Table.make("posts", {
        id,
        title: Column.text(),
        body: Column.text().nullable(),
      });
      const byTitle = Index.make("posts_title_idx", posts2, [posts2.title]);
      const wider = Database.make("app", { users: users1, posts: posts2, byTitle }).pipe(dropCode);
      const report = yield* check(trunk, wider);
      expect(report.problems).toEqual([]);
      expect(report.changes).toMatchObject([{ version: Option.none(), breaking: [] }]);

      const narrower = Database.make("app", {
        users: users1,
        posts: Table.make("posts", { id }),
      }).pipe(dropCode);
      expect(yield* problems(trunk, narrower)).toEqual([
        expect.stringContaining("no version declares that it would drop column posts.title"),
      ]);
      // The loss is only declared for what a version changes.
      expect(yield* problems(first, Database.make("app", { users: users1 }))).toEqual([
        expect.stringContaining("drop table posts"),
      ]);
    }),
  );

  it.effect("a merged version can't be removed, renamed or reordered", () =>
    Effect.gen(function* () {
      const both = trunk.pipe(addTags);
      expect(yield* problems(both, trunk)).toEqual([
        expect.stringContaining('version "add-tags" is gone'),
      ]);
      const renamed = trunk.pipe(Database.add("tags", { tags }));
      expect(yield* problems(both, renamed)).toEqual([
        expect.stringContaining('version "add-tags" is gone'),
      ]);
      const reordered = first.pipe(addTags, dropCode);
      const moved: unknown = expect.stringContaining(
        'version "add-tags" comes before version "drop-code"',
      );
      expect(yield* problems(both, reordered)).toEqual([moved]);
      // Two branches each added one: the merged one stays first.
      expect(yield* problems(trunk, reordered)).toEqual([moved]);
      expect(yield* problems(trunk, both)).toEqual([]);
    }),
  );

  it.effect("a merged version can't be edited", () =>
    Effect.gen(function* () {
      const olderUsers = Table.make("users", { id, name: Column.text(), code: Column.integer() });
      const rewritten = Database.make("app", { users: olderUsers, posts }).pipe(dropCode);
      expect(yield* problems(trunk, rewritten)).toEqual([
        "the first version was changed: alter column users.code. Restore it, and make the change in a new version.",
      ]);

      const posts2 = Table.make("posts", { id, title: Column.text(), views: Column.bigint() });
      const more = first.pipe(
        Database.add("drop-code", { users: users2, posts: posts2 }, { drops: ["users.code"] }),
      );
      expect(yield* problems(trunk, more)).toEqual([
        expect.stringContaining('version "drop-code" was changed: it now changes table:posts too'),
      ]);

      const undeclared = first.pipe(Database.add("drop-code", { users: users2 }));
      expect(yield* problems(trunk, undeclared)).toEqual([
        expect.stringContaining("no longer declares every loss"),
      ]);

      const moves = first.pipe(
        Database.add(
          "drop-code",
          { users: users2 },
          { drops: ["users.code"], run: () => Effect.void },
        ),
      );
      expect(yield* problems(trunk, moves)).toEqual([
        expect.stringContaining("it now runs a data step"),
      ]);
      expect(yield* problems(moves, trunk)).toEqual([
        expect.stringContaining("it no longer runs its data step"),
      ]);
    }),
  );

  it.effect("renames lose nothing, but break the app version before", () =>
    Effect.gen(function* () {
      const accounts = Table.make("accounts", { id, fullName: Column.text(), code: Column.text() });
      const renamed = first.pipe(
        Database.add(
          "accounts",
          { accounts },
          { renames: { users: "accounts", "users.name": "fullName" } },
        ),
      );
      const report = yield* check(first, renamed);
      expect(report.problems).toEqual([]);
      expect(report.changes[0]?.breaking).toEqual([
        "rename column users.name to fullName",
        "rename table users to accounts",
      ]);
      const unnamed = first.pipe(Database.add("accounts", { accounts }, { drops: ["users"] }));
      expect(yield* problems(renamed, unnamed)).toEqual([
        expect.stringContaining("its renames are different"),
      ]);
    }),
  );

  it.effect("steps without a name go by their position", () =>
    Effect.gen(function* () {
      const objects = { users: users1, posts, tags };
      const unnamed = Database.add(first, objects, () => Effect.void);
      expect(yield* problems(unnamed, first)).toEqual([
        expect.stringContaining("version step 1 is gone"),
      ]);
      // Databases that ran it by position don't run it again once it has a name.
      const named = first.pipe(Database.add("tags", { tags }, { run: () => Effect.void }));
      expect(yield* problems(unnamed, named)).toEqual([]);
      expect(yield* problems(unnamed, unnamed.pipe(dropCode))).toEqual([]);
      const lossy = Database.add(first, { users: users2, posts }, () => Effect.void);
      expect(yield* problems(first, lossy)).toEqual([
        expect.stringContaining("version step 1 would drop column users.code"),
      ]);
    }),
  );

  it.effect(
    "a version that fills a new required column still breaks inserts by the app before it",
    () =>
      Effect.gen(function* () {
        const filled = Table.make("posts", {
          id,
          title: Column.text(),
          slug: Column.text(),
          views: Column.integer().default(0),
        });
        const report = yield* check(
          first,
          first.pipe(
            Database.add(
              "slugs",
              { posts: filled },
              {
                run: (_, to) =>
                  to
                    .update(filled)
                    .set({ slug: sql`lower(${filled.title})`.as(Schema.String) })
                    .all(),
              },
            ),
          ),
        );
        expect(report.problems).toEqual([]);
        expect(report.changes[0]?.breaking).toEqual(["require column posts.slug"]);
      }),
  );

  it.effect("reports a change the dialect can't make", () =>
    Effect.gen(function* () {
      const base = Database.make("app", { notes: notes(["happy", "sad"]) });
      const fewer = base.pipe(Database.add("only-happy", { notes: notes(["happy"]) }));
      expect(yield* problems(base, fewer)).toEqual([
        expect.stringContaining('version "only-happy" can\'t be applied'),
      ]);
    }),
  );
});
