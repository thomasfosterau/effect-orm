import { describe, expect, it } from "@effect/vitest";
import {
  Column,
  Constraint,
  Database,
  Dialect,
  Snapshot,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import type { AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import * as Array from "effect/Array";
import * as Schema from "effect/Schema";
import { Annotation, Derive, References } from "../src/index.ts";

const statuses = ["draft", "published", "author's cut"] as const;

const dbColumn = Annotation.dbColumnFor<
  "boolean" | "document" | "integer" | "numeric" | "text" | "timestamp" | "uuid"
>();

const Settings = Schema.Struct({ theme: Schema.String });

class Article extends Schema.Class<Article>("Article")({
  title: dbColumn(Schema.NonEmptyString, { column: "title", kind: "text", notNull: true }),
  subtitle: Schema.OptionFromNullOr(
    dbColumn(Schema.String, { column: "sub_title", kind: "text", notNull: false }),
  ),
  status: dbColumn(Schema.Literals(statuses), {
    column: "status",
    kind: "text",
    notNull: true,
    default: "draft",
  }),
  words: dbColumn(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), {
    column: "word_count",
    kind: "integer",
    notNull: true,
    default: 0,
  }),
  year: Schema.optionalKey(
    dbColumn(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9999 })), {
      column: "year",
      kind: "integer",
      notNull: false,
    }),
  ),
  rating: Schema.NullOr(
    dbColumn(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(5)), {
      column: "rating",
      kind: "numeric",
      notNull: false,
      checkName: "a_fair_rating",
    }),
  ),
  featured: dbColumn(Schema.Boolean, {
    column: "featured",
    kind: "boolean",
    notNull: true,
    default: false,
  }),
  publishedAt: dbColumn(Schema.NullOr(Schema.DateTimeUtcFromString), {
    column: "published_at",
    kind: "timestamp",
    notNull: false,
  }),
  settings: dbColumn(Settings, { column: "settings", kind: "document", notNull: true }),
  authorId: dbColumn(Schema.String, {
    column: "author_id",
    kind: "uuid",
    notNull: true,
    references: {
      table: "authors",
      column: "author_key",
      onDelete: "cascade",
      onUpdate: "restrict",
    },
  }),
  /** Not stored. */
  readingMinutes: Schema.Int,
}) {}

const dialects = [
  {
    name: "Postgres",
    dialect: Dialect.postgres,
    make: Pg.Table.make,
    builders: {
      boolean: () => Pg.Column.boolean(),
      document: () => Pg.Column.jsonb(Settings),
      integer: () => Pg.Column.integer(),
      numeric: () => Pg.Column.doublePrecision(),
      text: () => Pg.Column.text(),
      timestamp: () => Pg.Column.timestamp(),
      uuid: () => Pg.Column.uuid(),
    },
  },
  {
    name: "SQLite",
    dialect: Dialect.sqlite,
    make: Sqlite.Table.make,
    builders: {
      boolean: () => Sqlite.Column.boolean(),
      document: () => Sqlite.Column.json(Settings),
      integer: () => Sqlite.Column.integer(),
      numeric: () => Sqlite.Column.real(),
      text: () => Sqlite.Column.text(),
      timestamp: () => Sqlite.Column.timestamp(),
      uuid: () => Sqlite.Column.text(),
    },
  },
];

describe.each(dialects)("a table derived from a model on $name", ({ dialect, make, builders }) => {
  const authors = make("authors", { key: builders.uuid().named("author_key").primaryKey() });

  const snapshotOf = (table: Table.AnyTable) =>
    Snapshot.fromDatabase(Database.make("app", { authors, table }), dialect);

  const handWritten = make(
    "articles",
    {
      id: Column.integer().autoIncrement(),
      title: builders.text(),
      subtitle: builders.text().named("sub_title").nullable(),
      status: builders.text().default("draft"),
      words: builders.integer().named("word_count").default(0),
      year: builders.integer().nullable(),
      rating: builders.numeric().nullable(),
      featured: builders.boolean().default(false),
      publishedAt: builders.timestamp().named("published_at").nullable(),
      settings: builders.document(),
      authorId: builders
        .uuid()
        .named("author_id")
        .references((): Column.ColumnRef<string> => authors.key, {
          onDelete: "cascade",
          onUpdate: "restrict",
        }),
    },
    (self) => [
      Constraint.check(
        "articles_status_valid",
        sql`${self.status} IN ('draft', 'published', 'author''s cut')`,
      ),
      Constraint.check("articles_word_count_non_negative", sql`${self.words} >= 0`),
      Constraint.check(
        "articles_year_range",
        sql`${self.year} IS NULL OR ${self.year} BETWEEN 1 AND 9999`,
      ),
      Constraint.check(
        "a_fair_rating",
        sql`${self.rating} IS NULL OR ${self.rating} > 0 AND ${self.rating} <= 5`,
      ),
    ],
  );

  const references = References.make();
  const columns = Derive.columnsWith(builders, { resolveReference: references.resolve });
  const derived = make(
    "articles",
    { id: Column.integer().autoIncrement(), ...columns(Article.fields) },
    Derive.checks(Article.fields),
  );
  // After the table that points at it: a reference is looked up when first used.
  references.register(authors);

  it("needs no migration from its hand-written equivalent", () => {
    expect(snapshotOf(derived)).toEqual(snapshotOf(handWritten));
    expect(Snapshot.diff(snapshotOf(handWritten), snapshotOf(derived))).toEqual([]);
  });
});

interface Generated {
  readonly lowerOf: string;
}

const linkColumn = Annotation.dbColumnFor<"integer" | "text" | "uuid", Generated>();

const Link = {
  sourceId: linkColumn(Schema.String, {
    column: "source_id",
    kind: "uuid",
    notNull: true,
    references: {
      table: "node",
      column: "id",
      onDelete: "cascade",
      typed: { column: "type", kind: "text" },
    },
  }),
  holder: Schema.OptionFromNullOr(
    linkColumn(Schema.String, {
      column: "held_by_id",
      kind: "uuid",
      notNull: false,
      references: {
        table: "node",
        column: "id",
        typed: { column: "type", kind: "text", family: () => ["people", "o'neills"] },
      },
    }),
  ),
  label: linkColumn(Schema.String, { column: "link_label", kind: "text", notNull: true }),
  folded: linkColumn(Schema.String, {
    column: "folded",
    kind: "text",
    notNull: true,
    generated: { lowerOf: "label" },
  }),
  width: linkColumn(Schema.Int.check(Schema.isGreaterThan(0)), {
    column: "width",
    kind: "integer",
    notNull: false,
    check: false,
  }),
};

const generate = ({ lowerOf }: Generated, column: (key: string) => AnyExpr) =>
  sql`lower(${column(lowerOf)})`;

describe.each(dialects)(
  "typed references and generated columns on $name",
  ({ dialect, make, builders }) => {
    const node = make(
      "node",
      { id: builders.uuid().primaryKey(), type: builders.text() },
      (self) => [Constraint.unique().on(self.id, self.type)],
    );
    const snapshotOf = (table: Table.AnyTable) =>
      Snapshot.fromDatabase(Database.make("app", { node, table }), dialect);

    const handWritten: Table.AnyTable = make(
      "links",
      {
        sourceId: builders.uuid().named("source_id"),
        sourceType: builders.text().named("source_type"),
        holder: builders.uuid().named("held_by_id").nullable(),
        holderType: builders.text().named("held_by_type").nullable(),
        label: builders.text().named("link_label"),
        folded: builders
          .text()
          .generatedAlwaysAs((): AnyExpr => sql`lower(${Table.getColumns(handWritten)["label"]})`),
        width: builders.integer().nullable(),
      },
      (self) => [
        Constraint.foreignKey({
          name: "links_source_fk",
          columns: [self.sourceId, self.sourceType],
          foreignColumns: [node.id, node.type],
          onDelete: "cascade",
        }),
        Constraint.check(
          "links_held_by_null_pair",
          sql`(${self.holder} IS NULL) = (${self.holderType} IS NULL)`,
        ),
        Constraint.check(
          "links_held_by_family",
          sql`${self.holderType} IN ('people', 'o''neills')`,
        ),
        Constraint.foreignKey({
          name: "links_held_by_fk",
          columns: [self.holder, self.holderType],
          foreignColumns: [node.id, node.type],
        }),
      ],
    );

    const references = References.make();
    const resolveReference = references.resolve;
    const derived = make(
      "links",
      Derive.columnsWith(builders, { resolveReference, generate })(Link),
      (self) => [
        ...Derive.checks(Link)(self),
        ...Derive.typedReferences(Link, { resolveReference })(self),
      ],
    );
    references.register(node);

    it("need no migration from their hand-written equivalent", () => {
      expect(snapshotOf(derived)).toEqual(snapshotOf(handWritten));
    });
  },
);

describe("Derive.checks", () => {
  const model = {
    status: Article.fields.status,
    words: Article.fields.words,
    wide: dbColumn(Schema.Int, { column: "wide", kind: "integer", notNull: true }),
    below: dbColumn(Schema.Finite.check(Schema.isLessThan(10)), {
      column: "below",
      kind: "integer",
      notNull: true,
    }),
    level: dbColumn(Schema.NullOr(Schema.Literals([1, 2])), {
      column: "level",
      kind: "integer",
      notNull: false,
    }),
  };
  const columns = Derive.columnsWith({
    integer: () => Column.integer(),
    text: () => Column.text(),
  });
  const table = Table.make("readings", columns(model));
  const names = (checks: Derive.Checks) => Array.map(checks(table), ({ name }) => name);

  it("names each CHECK for what it limits", () => {
    expect(names(Derive.checks(model))).toEqual([
      "readings_status_valid",
      "readings_word_count_non_negative",
      "readings_below_max",
      "readings_level_valid",
    ]);
    expect(names(Derive.boundChecks(model, { prefix: "old" }))).toEqual([
      "old_word_count_non_negative",
      "old_below_max",
    ]);
    expect(names(Derive.literalChecks(model))).toEqual([
      "readings_status_valid",
      "readings_level_valid",
    ]);
  });

  it("refuses a table without the field's column", () => {
    const other = Table.make("other", { id: Column.integer() });
    expect(() => Derive.checks(model)(other)).toThrow(DeclarationError);
  });
});

describe("a declaration that can't be derived", () => {
  const fields = { authorId: Article.fields.authorId };

  it("throws for a kind with no builder, an inherited name included", () => {
    const odd = {
      odd: Annotation.dbColumn(Schema.String, { column: "odd", kind: "toString", notNull: true }),
    };
    expect(() => Derive.columnsWith({ text: () => Column.text() })(odd)).toThrow(
      /"odd" is of kind "toString"/,
    );
  });

  it("throws for a foreign key with no way to resolve it", () => {
    expect(() => Derive.columnsWith({ uuid: () => Column.text() })(fields)).toThrow(
      /no resolveReference/,
    );
  });

  it("throws for a generated column with no expression, or one that reads no field", () => {
    const text = { text: () => Column.text() };
    const { folded } = Link;
    expect(() => Derive.columnsWith(text)({ folded })).toThrow(/no generate was given/);
    expect(() => Derive.columnsWith(text, { generate })({ folded })).toThrow(/reads "label"/);
  });

  it("throws for a typed reference whose type has nowhere to go, or no types to allow", () => {
    const builders = { text: () => Column.text(), uuid: () => Column.text() };
    const columns = Derive.columnsWith(builders);
    expect(() => columns({ sourceId: Link.sourceId, sourceType: Link.label })).toThrow(
      /"sourceType" has the key/,
    );

    const references = References.make();
    references.register(Table.make("node", { id: Column.text(), type: Column.text() }));
    const none = {
      ownerId: linkColumn(Schema.String, {
        column: "owner_id",
        kind: "uuid",
        notNull: true,
        references: {
          table: "node",
          column: "id",
          typed: { column: "type", kind: "text", family: [] },
        },
      }),
    };
    const constraints = Derive.typedReferences(none, { resolveReference: references.resolve });
    expect(() => constraints(Table.make("owned", columns(none)))).toThrow(/allows no types/);
    expect(() => constraints(Table.make("bare", { ownerId: Column.text() }))).toThrow(
      /no column for it/,
    );
  });

  it("throws for a foreign key to a table or column that was never registered", () => {
    const references = References.make();
    const resolve = references.resolve({ table: "authors", column: "author_key" });
    expect(resolve).toThrow(/No table "authors"/);
    references.register(Table.make("authors", { id: Column.text() }));
    expect(resolve).toThrow(/has no column "author_key"/);
  });
});
