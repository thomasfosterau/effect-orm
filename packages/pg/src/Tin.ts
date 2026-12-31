/**
 * TIN, PlanetScale's full-text search: an index type, the `==>` operator
 * with the TINQL query language, BM25 scores and highlighting. Declare
 * `Tin.extension` and an index from `Tin.index` in the database:
 *
 *     const posts = Table.make("posts", { id: Column.bigint(), body: Column.text() })
 *     const postsBody = Tin.index("posts_body_tin", posts, posts.body, { stemmer: "en" })
 *     const app = Database.make("app", Tin.extension, posts, postsBody)
 *
 *     db.select({ id: posts.id, score: Tin.score(posts), snippet: Tin.highlight(posts.body) })
 *       .from(posts)
 *       .where(Tin.search(posts.body, Tinql.allWords(input)))
 *       .orderBy(desc(Tin.score(posts)), asc(posts.id))
 *       .limit(10)
 *
 * Build queries from user input with `Tinql`, which escapes it. A string
 * passed to `search` is TINQL as written (`"apple AND \"fuji apple\""`).
 *
 * `score`, `fullScore` and `maxScore` need a TIN index scan in the same
 * query (a `search` on an indexed column); elsewhere Postgres raises an
 * error. On PlanetScale, `CREATE EXTENSION tin` may first need a cluster
 * update. For local development and CI, PlanetScale's Lead extension
 * implements the same SQL under the same name, without the index.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import { Table } from "@thomasfosterau/effect-orm";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import {
  type Expr,
  isExpr,
  make,
  type Node,
  param,
  raw,
  SqlBoolean,
  SqlNumber,
  type OrNullable,
  type NullableIf,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import * as Tinql from "./Tinql.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import { withAndWhere } from "./internal/indexOptions.ts";

/** The `tin` extension. */
export const extension: Extension.Extension<"tin"> = Extension.make("tin");

type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
type NullIf<Inputs, T> = NullableIf<Inputs, T>;

/** A TINQL query: built with `Tinql`, a string of TINQL, or an expression giving one. */
export type QueryArg<L extends string> = Tinql.Query | string | Expr<OrNullable<string>, L>;

const queryNode = (queryArg: QueryArg<string>): Node =>
  isExpr(queryArg)
    ? queryArg.node
    : param(Tinql.isQuery(queryArg) ? queryArg.text : queryArg, Schema.String);

const textNode = (target: Expr<OrNullable<string>, string> | string): Node =>
  isExpr(target) ? target.node : param(target, Schema.String);

const call = (name: string, args: ReadonlyArray<Node | Option.Option<Node>>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args
    .flatMap((arg) => (Option.isOption(arg) ? Option.toArray(arg) : [arg]))
    .forEach((node, position) => parts.push(...(position ? [", ", node] : [node])));
  return raw(...parts, ")");
};

const named = (name: string, value: Option.Option<Node>): Option.Option<Node> =>
  Option.map(value, (node) => raw(`${name} => `, node));

const real = (count?: number): Option.Option<Node> =>
  Option.map(Option.fromUndefinedOr(count), (value) => raw(param(value, Schema.Finite), "::real"));

const texts = (values?: ReadonlyArray<string>): Option.Option<Node> =>
  Option.map(Option.fromUndefinedOr(values), (vs) =>
    Array.isReadonlyArrayEmpty(vs)
      ? raw("ARRAY[]::text[]")
      : raw(
          "ARRAY[",
          ...vs.flatMap((value, position) => [position ? ", " : "", param(value, Schema.String)]),
          "]",
        ),
  );

const stringArg = (value?: string): Option.Option<Node> =>
  Option.map(Option.fromUndefinedOr(value), (text) => param(text, Schema.String));

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * `column ==> query`: whether the text matches a TINQL query. Use it on a
 * column (or the exact expression) a TIN index covers.
 */
export const search = <T extends OrNullable<string>, L extends string, Q extends QueryArg<string>>(
  column: Expr<T, L>,
  query: Q,
): Expr<NullIf<T | TypeOf<Q>, boolean>, L | TablesOf<Q> | PostgresOnly> =>
  make(raw("(", column.node, " ==> ", queryNode(query), ")"), resultOf(SqlBoolean, column, query));

/** `column ==> ANY (ARRAY[...])`: whether the text matches any of the queries. */
export const searchAny = <T extends OrNullable<string>, L extends string>(
  column: Expr<T, L>,
  queries: ReadonlyArray<Tinql.Query | string>,
): Expr<NullIf<T, boolean>, L | PostgresOnly> =>
  Array.isReadonlyArrayEmpty(queries)
    ? make(raw("FALSE"), resultOf(SqlBoolean, column))
    : make(
        raw(
          "(",
          column.node,
          " ==> ANY (ARRAY[",
          ...queries.flatMap((query, position) => [position ? ", " : "", queryNode(query)]),
          "]::text[]))",
        ),
        resultOf(SqlBoolean, column),
      );

// ---------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------

const ctid = (table: Table.AnyTable): Node => ({
  _tag: "Column",
  table: Table.meta(table).name,
  name: "ctid",
});

export interface ScoreOptions {
  /**
   * Leave out of the score terms found in at least this fraction of the
   * documents (0.10 by default); above 1 keeps every term.
   */
  readonly denseRatio?: number;
  /** BM25 `k1` for this query (the index's by default). */
  readonly k1?: number;
  /** BM25 `b` for this query (the index's by default). */
  readonly b?: number;
  /** Terms to score as well, analyzed like the index. */
  readonly termAdd?: ReadonlyArray<string>;
  /** Terms to score instead of the query's. */
  readonly termReplace?: ReadonlyArray<string>;
}

/**
 * `tin.score(ctid)`: the row's BM25 relevance for the query's `search`es on
 * TIN-indexed columns of `table` (combined across them). Order by it
 * descending, with a unique key after it for a stable order.
 */
export const score = <T extends Table.AnyTable>(
  table: T,
  options: ScoreOptions = {},
): Expr<number, Table.Name<T> | PostgresOnly> =>
  make(
    call("tin.score", [
      ctid(table),
      named("dense_ratio", real(options.denseRatio)),
      named("k1", real(options.k1)),
      named("b", real(options.b)),
      named("term_add", texts(options.termAdd)),
      named("term_replace", texts(options.termReplace)),
    ]),
    SqlNumber,
  );

/** `tin.full_score(ctid)`: BM25 over every query term, common ones included. */
export const fullScore = <T extends Table.AnyTable>(
  table: T,
  options: Pick<ScoreOptions, "k1" | "b"> = {},
): Expr<number, Table.Name<T> | PostgresOnly> =>
  make(
    options.k1 === undefined && options.b === undefined
      ? call("tin.full_score", [ctid(table)])
      : call("tin.full_score", [
          ctid(table),
          Option.getOrElse(real(options.k1), () => raw("NULL::real")),
          Option.getOrElse(real(options.b), () => raw("NULL::real")),
        ]),
    SqlNumber,
  );

/**
 * `tin.max_score(ctid)`: the best score among the query's matches, the same
 * on every row: divide `score` by it for relevance from 0 to 1.
 */
export const maxScore = <T extends Table.AnyTable>(
  table: T,
): Expr<number, Table.Name<T> | PostgresOnly> =>
  make(call("tin.max_score", [ctid(table)]), SqlNumber);

// ---------------------------------------------------------------------------
// Highlighting
// ---------------------------------------------------------------------------

export interface HighlightOptions<L extends string = never> {
  /** Before each match, `<b>` by default. May use `$QUERY_PART` and `$QUERY_LABEL`. */
  readonly begin?: string;
  /** After each match, `</b>` by default. */
  readonly end?: string;
  /** The query to highlight; by default the statement's `search` on the same column. */
  readonly query?: QueryArg<L>;
}

/**
 * `tin.highlight(text)`: the text with each span that produced the match
 * wrapped in tags. Escape the text for HTML yourself if it may hold markup.
 */
export const highlight = <T extends OrNullable<string>, L extends string, Q extends string = never>(
  text: Expr<T, L> | string,
  options: HighlightOptions<Q> = {},
): Expr<NullIf<T, string>, L | Q | PostgresOnly> =>
  make(
    call("tin.highlight", [
      textNode(text),
      named("begin_tag", stringArg(options.begin)),
      named("end_tag", stringArg(options.end)),
      named("query", Option.map(Option.fromUndefinedOr(options.query), queryNode)),
    ]),
    resultOf(Schema.String, text, options),
  );

/** `tin.highlight_ansi(text)`: highlighted with ANSI colours, for a terminal. */
export const highlightAnsi = <
  T extends OrNullable<string>,
  L extends string,
  Q extends string = never,
>(
  text: Expr<T, L> | string,
  options: { readonly wrapTo?: number; readonly query?: QueryArg<Q> } = {},
): Expr<NullIf<T, string>, L | Q | PostgresOnly> =>
  make(
    call("tin.highlight_ansi", [
      textNode(text),
      named(
        "wrap_to",
        Option.map(Option.fromUndefinedOr(options.wrapTo), (weight) =>
          raw(param(weight, Schema.Int), "::integer"),
        ),
      ),
      named("query", Option.map(Option.fromUndefinedOr(options.query), queryNode)),
    ]),
    resultOf(Schema.String, text, options),
  );

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------

/** Snowball stemmers TIN has, by language code. */
export type Stemmer =
  | "ar"
  | "da"
  | "nl"
  | "en"
  | "fi"
  | "fr"
  | "de"
  | "el"
  | "hu"
  | "it"
  | "no"
  | "pt"
  | "ro"
  | "ru"
  | "es"
  | "sv"
  | "ta"
  | "tr";

export interface IndexOptions {
  /** BM25 term-frequency saturation (1.2 by default). */
  readonly k1?: number;
  /** BM25 length normalization, 0 to 1 (0.75 by default). */
  readonly b?: number;
  /** Terms `score` leaves out, as stored (lowercased, and stemmed with a stemmer). */
  readonly scoreStopWords?: ReadonlyArray<string>;
  /** Split on Unicode word boundaries (default) or whitespace only. */
  readonly tokenizer?: "unicode" | "whitespace";
  readonly caseFolding?: "fold" | "preserve";
  readonly accentFolding?: "fold" | "preserve";
  /** Match inflected words as one term. Needs case folding. */
  readonly stemmer?: Stemmer;
  readonly longTokens?: "split" | "truncate" | "discard";
  /** 4 to 2692 (256 by default). */
  readonly maxTokenBytes?: number;
  readonly graphemes?: "emoji" | "retain" | "discard";
  readonly positionGaps?: "preserve" | "collapse";
  readonly initialSegmentCount?: number;
  readonly targetSegmentCount?: number;
  readonly maxMutableSegmentSize?: number;
  readonly maxMergedSegmentSize?: number;
  readonly deadPercentThreshold?: number;
  /** A partial index: only rows matching it. Queries must imply it to use the index. */
  readonly where?: Expr<OrNullable<boolean>, string>;
}

const optionNames: globalThis.Record<Exclude<keyof IndexOptions, "where">, string> = {
  k1: "k1",
  b: "b",
  scoreStopWords: "score_stop_words",
  tokenizer: "tokenizer",
  caseFolding: "case_folding",
  accentFolding: "accent_folding",
  stemmer: "stemmer",
  longTokens: "long_tokens",
  maxTokenBytes: "max_token_bytes",
  graphemes: "graphemes",
  positionGaps: "position_gaps",
  initialSegmentCount: "initial_segment_count",
  targetSegmentCount: "target_segment_count",
  maxMutableSegmentSize: "max_mutable_segment_size",
  maxMergedSegmentSize: "max_merged_segment_size",
  deadPercentThreshold: "dead_percent_threshold",
};

/**
 * A TIN index on one `text` (or `citext`) column or text expression. Each
 * index covers one; index every column you search. Changing tokenization
 * options recreates the index, so rows are tokenized again.
 */
export const index = <const N extends string, T extends Table.AnyTable>(
  name: N,
  table: T,
  column: Expr<OrNullable<string>, Table.Scope<T>>,
  options: IndexOptions = {},
): Index.Index<N, "tin"> => {
  const withOptions: globalThis.Record<string, string | number> = {};
  Array.forEach(Record.toEntries(optionNames), ([key, sqlName]) => {
    const value = options[key];
    if (value === undefined) return;
    withOptions[sqlName] =
      Predicate.isString(value) || Predicate.isNumber(value) ? value : value.join(",");
  });
  return Index.make(name, table, [column], {
    using: "tin",
    // SAFETY: the condition is over the index's table, as the options type it.
    ...withAndWhere(withOptions, options.where as never),
    requires: [extension],
  });
};

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

/**
 * `tin.score_inspect(index, query)`: the terms a `score` with these options
 * would count, with their weights, after stop words and dense terms.
 */
export const scoreInspect = (
  indexRef: { readonly name: string } | string,
  query: Tinql.Query | string,
  options: Pick<ScoreOptions, "denseRatio" | "termAdd" | "termReplace"> = {},
): Effect.Effect<
  ReadonlyArray<{ readonly term: string; readonly weight: number }>,
  SqlError,
  SqlClient.SqlClient
> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const name = Predicate.isString(indexRef) ? indexRef : indexRef.name;
    const text = Tinql.isQuery(query) ? query.text : query;
    const args = [
      sql`${name}::regclass`,
      sql`${text}`,
      ...(options.denseRatio !== undefined
        ? [sql`dense_ratio => ${options.denseRatio}::real`]
        : []),
      ...(options.termAdd !== undefined ? [sql`term_add => ${options.termAdd}::text[]`] : []),
      ...(options.termReplace !== undefined
        ? [sql`term_replace => ${options.termReplace}::text[]`]
        : []),
    ];
    return sql<{
      term: string;
      weight: number | string;
    }>`SELECT term, weight FROM tin.score_inspect(${sql.csv(args)}) ORDER BY term`.pipe(
      Effect.map((rows) => rows.map((row) => ({ term: row.term, weight: Number(row.weight) }))),
    );
  });
