/**
 * FTS5 full-text search: the extension, its tables and its functions.
 * FTS5 is compiled into most SQLite builds (`node:sqlite`, D1, libSQL), so
 * the extension loads nothing; declare it so the database records that it
 * relies on it.
 *
 *     const postsSearch = Fts5.table("posts_search", {
 *       title: Column.text(),
 *       body: Column.text(),
 *     }, { content: posts, tokenize: "porter unicode61" })
 *     const app = Database.make("app", Fts5.extension, posts, postsSearch)
 *
 *     db.select({ id: postsSearch.rowid, title: Fts5.highlight(postsSearch, postsSearch.title, "<b>", "</b>") })
 *       .from(postsSearch)
 *       .where(Fts5.match(postsSearch, Fts5.terms(input)))
 *       .orderBy(Fts5.rank(postsSearch))
 *
 * A table with `content` indexes another table (an "external content"
 * table): its columns are that table's, by SQL name, and its `rowid` is that
 * table's integer primary key. Triggers keep the index in step with the
 * table, and the migrator builds the index when it creates it.
 */
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as HashSet from "effect/HashSet";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import { Dialect, Table } from "@thomasfosterau/effect-orm";
import type { AnyColumnBuilder, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import {
  type AnyExpr,
  type Expr,
  isExpr,
  make as makeExpr,
  type Node,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  type OrNullable,
  nullable,
} from "@thomasfosterau/effect-orm/Expr";
import { integer } from "./Column.ts";
import * as Extension from "./Extension.ts";
import * as VirtualTable from "./VirtualTable.ts";
import { isNumber } from "effect/Predicate";
import * as Array from "effect/Array";
import * as String from "effect/String";
import * as Record from "effect/Record";

const quote = Dialect.sqlite.quote;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** The `rowid` every FTS5 table has: optional on insert. */
export type RowidColumn = ColumnBuilder<typeof SqlInt, true, true, true>;

export interface TableOptions<K extends string> {
  /**
   * Index another table's rows ("external content"): the FTS5 columns are
   * that table's columns of the same SQL name, and `rowid` is
   * `contentRowid`. Triggers on the table keep the index up to date (turn
   * them off with `sync: false`). `""` makes a contentless table, which
   * stores only the index.
   */
  readonly content?: Table.AnyTable | "";
  /** The content table's integer key, for `rowid`. Its primary key by default. */
  readonly contentRowid?: AnyExpr;
  /** Keep an external content index up to date with triggers. Default `true`. */
  readonly sync?: boolean;
  /** Columns stored but not indexed (`UNINDEXED`), by key. */
  readonly unindexed?: ReadonlyArray<K>;
  /** The tokenizer, e.g. `"porter unicode61"` or `"trigram"`. */
  readonly tokenize?: string;
  /** Prefix indexes, by prefix length in characters, for fast `term*` queries. */
  readonly prefix?: number | ReadonlyArray<number>;
  /** How much detail the index keeps: `"full"` (default), `"column"` or `"none"`. */
  readonly detail?: "full" | "column" | "none";
  /** `columnsize=0`: don't store column sizes (bm25 then counts every column as one token). */
  readonly columnsize?: boolean;
  /** `contentless_delete=1`: a contentless table that supports DELETE and UPDATE. */
  readonly contentlessDelete?: boolean;
}

/** An FTS5 table: its columns, plus `rowid`. */
export type Fts5Table<Name extends string, B> = VirtualTable.VirtualTable<
  Name,
  Table.BindColumns<Name, Omit<{ readonly rowid: RowidColumn }, keyof B> & B>,
  "fts5"
>;

/** Any FTS5 table, or an alias of one. */
export type AnyFts5Table = Table.AnyTable;

const contentKey = (anyTable: Table.AnyTable): AnyExpr =>
  Table.requirePrimaryKey(anyTable, "An FTS5 content table");

const columnName = (anyExpr: AnyExpr): string => {
  if (anyExpr.node._tag !== "Column")
    throw new DeclarationError({ message: "FTS5: contentRowid must be a column" });
  return anyExpr.node.name;
};

type TableFn = <
  const Name extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  name: Name,
  columns: B,
  options?: TableOptions<Extract<keyof B, string>>,
) => Fts5Table<Name, B>;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name, columns, options = {}) => {
    const nameOf = VirtualTable.columnNameOf(columns);
    const own = Record.keys(columns).filter((key) => key !== "rowid");
    const ftsColumns = own.map((key) => quote(nameOf(key)));
    const unindexed = HashSet.fromIterable<string>(options.unindexed ?? []);
    const content = options.content;
    const external = content !== undefined && content !== "";
    const contentTable = external ? Table.getName(content) : undefined;
    const rowid = external ? columnName(options.contentRowid ?? contentKey(content)) : undefined;
    if (external) {
      const available = HashSet.fromIterable(
        Record.values(Table.getColumns(content)).map((value) => value.name),
      );
      Array.forEach(own, (key) => {
        if (!HashSet.has(available, nameOf(key))) {
          throw new DeclarationError({
            message: `FTS5 table ${name}: content table ${contentTable} has no column ${nameOf(key)}`,
          });
        }
      });
    }
    const prefix =
      options.prefix === undefined
        ? undefined
        : isNumber(options.prefix)
          ? [options.prefix]
          : options.prefix;
    const args = [
      ...own.map(
        (key) => `${quote(nameOf(key))}${HashSet.has(unindexed, key) ? " UNINDEXED" : ""}`,
      ),
      ...(content === "" ? ["content=''"] : []),
      ...(external
        ? [`content=${literal(contentTable ?? "")}`, `content_rowid=${literal(rowid ?? "")}`]
        : []),
      ...(options.tokenize !== undefined ? [`tokenize=${literal(options.tokenize)}`] : []),
      ...(prefix !== undefined ? [`prefix=${literal(prefix.join(" "))}`] : []),
      ...(options.detail !== undefined ? [`detail=${options.detail}`] : []),
      ...(options.columnsize === false ? ["columnsize=0"] : []),
      ...(options.contentlessDelete ? ["contentless_delete=1"] : []),
    ];
    const sync = external && options.sync !== false;
    const quoteText = quote(name);
    const triggers = (["ai", "ad", "au"] as const).map((text) => quote(`${name}_${text}`));
    const cols = ftsColumns.join(", ");
    const values = (row: "new" | "old") =>
      [
        `${row}.${quote(rowid ?? "rowid")}`,
        ...ftsColumns.map((ftsColumn) => `${row}.${ftsColumn}`),
      ].join(", ");
    const insert = `INSERT INTO ${quoteText} (rowid, ${cols}) VALUES (${values("new")})`;
    const remove = `INSERT INTO ${quoteText} (${quoteText}, rowid, ${cols}) VALUES ('delete', ${values("old")})`;
    const ct = contentTable !== undefined ? quote(contentTable) : "";
    // SAFETY: the table is built from the declared columns, named `name`, as `TableFn` states.
    return VirtualTable.make(name, {
      extension,
      module: "fts5",
      columns: { rowid: integer().autoIncrement(), ...columns },
      args,
      copyColumns: own.map((key) => nameOf(key)),
      rowid: true,
      copy: external ? "rebuild" : content === "" ? "none" : "rows",
      dependsOn: external ? [content] : [],
      after: () => [
        ...(sync
          ? [
              `CREATE TRIGGER ${triggers[0]} AFTER INSERT ON ${ct} BEGIN ${insert}; END`,
              `CREATE TRIGGER ${triggers[1]} AFTER DELETE ON ${ct} BEGIN ${remove}; END`,
              `CREATE TRIGGER ${triggers[2]} AFTER UPDATE ON ${ct} BEGIN ${remove}; ${insert}; END`,
            ]
          : []),
        ...(external ? [`INSERT INTO ${quoteText} (${quoteText}) VALUES ('rebuild')`] : []),
      ],
      drop: sync ? triggers.map((trigger) => `DROP TRIGGER IF EXISTS ${trigger}`) : [],
    }) as never;
  };

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** The column named after the table, which stands for the whole row in MATCH and the functions. */
const self = (anyTable: Table.AnyTable): Node => {
  const tableMeta = Table.meta(anyTable);
  return { _tag: "Column", table: tableMeta.name, name: tableMeta.sqlName };
};

type NameOf<T> = T extends Table.AnyTable ? Table.Name<T> : never;
type TablesOf<A> = A extends Expr<any, infer L> ? L : never;

/** A query: a string sent as a parameter, or an expression. */
export type Query<L extends string = never> = string | Expr<OrNullable<string>, L>;

const queryNode = (query: Query<string>): Node =>
  isExpr(query) ? query.node : param(query, Schema.String);

/**
 * `target MATCH query`: rows (of a table) or a column whose text matches an
 * FTS5 query. Build the query with `terms` or `phrase` from user input, so
 * its syntax characters are searched for rather than parsed.
 */
export const match = <
  T extends Table.AnyTable | Expr<OrNullable<string>, string>,
  Q extends Query<string>,
>(
  target: T,
  query: Q,
): Predicate<(T extends Table.AnyTable ? NameOf<T> : TablesOf<T>) | TablesOf<Q> | SqliteOnly> =>
  makeExpr(
    raw(isExpr(target) ? target.node : self(target), " MATCH ", queryNode(query)),
    SqlBoolean,
  );

/**
 * The `rank` column: how well a row matches the query (`bm25` by default;
 * lower is better), for `orderBy`. Only meaningful with `match`.
 */
export const rank = <T extends Table.AnyTable>(table: T): Expr<number, NameOf<T> | SqliteOnly> => {
  const metaResult = Table.meta(table);
  return makeExpr({ _tag: "Column", table: metaResult.name, name: "rank" }, SqlNumber);
};

/** `bm25(table, ...weights)`: the match score (lower is better), weighing each column. */
export const bm25 = <T extends Table.AnyTable>(
  table: T,
  ...weights: ReadonlyArray<number>
): Expr<number, NameOf<T> | SqliteOnly> =>
  makeExpr(
    raw(
      "bm25(",
      self(table),
      ...weights.flatMap((weight) => [", ", param(weight, Schema.Finite)]),
      ")",
    ),
    SqlNumber,
  );

/** A column's position among the table's FTS5 columns, as `highlight` and `snippet` take it. */
const columnIndex = (table: Table.AnyTable, column?: AnyExpr): Node => {
  if (column === undefined) return raw("-1");
  const own = Record.values(Table.getColumns(table)).filter((value) => value.key !== "rowid");
  const index = own.findIndex(
    // SAFETY: a column's node names it; reading an absent `name` is `undefined`.
    (anyColumn) =>
      anyColumn.node === column.node || anyColumn.name === (column.node as { name?: string }).name,
  );
  if (index < 0)
    throw new DeclarationError({ message: `FTS5: not a column of ${Table.getName(table)}` });
  return raw(globalThis.String(index));
};

/** `highlight(table, column, open, close)`: the column's text with every match wrapped. */
export const highlight = <T extends Table.AnyTable>(
  table: T,
  column: Expr<OrNullable<string>, NameOf<T>>,
  open: string,
  close: string,
): Expr<Option.Option<string>, NameOf<T> | SqliteOnly> =>
  makeExpr(
    raw(
      "highlight(",
      self(table),
      ", ",
      columnIndex(table, column),
      ", ",
      param(open, Schema.String),
      ", ",
      param(close, Schema.String),
      ")",
    ),
    nullable(Schema.String),
  );

export interface SnippetOptions<L extends string> {
  /** The column to take the snippet from. The one with the best match by default. */
  readonly column?: Expr<OrNullable<string>, L>;
  readonly open?: string;
  readonly close?: string;
  /** Text marking cut text at either end. `"…"` by default. */
  readonly ellipsis?: string;
  /** The most tokens to return, 1 to 64. 16 by default. */
  readonly tokens?: number;
}

/** `snippet(table, column, open, close, ellipsis, tokens)`: a short fragment around the matches. */
export const snippet = <T extends Table.AnyTable>(
  table: T,
  options: SnippetOptions<NameOf<T>> = {},
): Expr<Option.Option<string>, NameOf<T> | SqliteOnly> =>
  makeExpr(
    raw(
      "snippet(",
      self(table),
      ", ",
      columnIndex(table, options.column),
      ", ",
      param(options.open ?? "", Schema.String),
      ", ",
      param(options.close ?? "", Schema.String),
      ", ",
      param(options.ellipsis ?? "…", Schema.String),
      ", ",
      param(options.tokens ?? 16, Schema.Int),
      ")",
    ),
    nullable(Schema.String),
  );

/** A phrase query for `text`: its words in order, with any FTS5 syntax in it taken literally. */
export const phrase = (text: string): string => `"${text.replaceAll('"', '""')}"`;

/**
 * A query for every word of `text` (implicitly ANDed), each taken literally:
 * what a search box should send. The last word matches as a prefix when
 * `prefix` is set, for search as you type. An empty input matches nothing.
 */
export const terms = (text: string, options?: { readonly prefix?: boolean }): string => {
  const words = text.split(/\s+/).filter((part) => String.isNonEmpty(part));
  if (Array.isReadonlyArrayEmpty(words)) return '""';
  return words
    .map(
      (word, index) =>
        `${phrase(word)}${options?.prefix && index === words.length - 1 ? " *" : ""}`,
    )
    .join(" ");
};

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** FTS5, compiled into SQLite. Declare it in a database with FTS5 tables. */
export const extension: Extension.Extension<"fts5"> = Extension.make("fts5");

/** An FTS5 virtual table. See `TableOptions`. */
export const table: TableFn = tableOf(extension);
