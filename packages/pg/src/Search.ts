/**
 * Postgres search operators: full-text (`@@`, `websearch_to_tsquery`,
 * `ts_rank`), trigram (`pg_trgm`) and vector distance (pgvector).
 *
 *     const q = Search.websearchToTsquery(docs.config, input)
 *     db.select({ id: docs.id, rank: Search.tsRankCd(docs.search, q) })
 *       .from(docs)
 *       .where(Search.matches(docs.search, q))
 *       .orderBy(desc(Search.tsRankCd(docs.search, q)))
 *
 *     db.select().from(items).orderBy(Search.cosineDistance(items.embedding, embedding)).limit(10)
 *
 * Trigram functions need `Extensions.pgTrgm` and distances
 * `Pgvector.extension`: declare them in the database.
 */
import * as Array from "effect/Array";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import {
  type AnyExpr,
  bindTo,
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

/** A `tsquery` value, as the `*Tsquery` functions build it. Only usable inside SQL. */
export interface TsQuery {
  readonly TsQuery: unique symbol;
}

/** `T`, or NULL when any of `Inputs` can be. */
type NullIf<Inputs, T> = NullableIf<Inputs, T>;

/** A text argument: an expression, or a value sent as a parameter. */
export type Text<L extends string> = Expr<OrNullable<string>, L> | string;

/**
 * A text search configuration: its name (`"english"`), or an expression such
 * as a `regconfig` column that stores each row's.
 */
export type Config<L extends string> = Expr<OrNullable<string>, L> | string;

type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;

const textNode = (value: Text<string>): Node =>
  isExpr(value) ? value.node : param(value, Schema.String);

const configNode = (value: Config<string>): Node =>
  isExpr(value) ? value.node : raw(param(value, Schema.String), "::regconfig");

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args.forEach((arg, index) => parts.push(...(index ? [", ", arg] : [arg])));
  return raw(...parts, ")");
};

const number = <T, L extends string>(node: Node, ...args: ReadonlyArray<unknown>): Expr<T, L> =>
  make(node, resultOf(SqlNumber, ...args));

// ---------------------------------------------------------------------------
// Full-text search
// ---------------------------------------------------------------------------

type QueryBuilder = {
  /** Parse `query` with the database's `default_text_search_config`. */
  <Q extends Text<string>>(query: Q): Expr<NullIf<TypeOf<Q>, TsQuery>, TablesOf<Q> | PostgresOnly>;
  /** Parse `query` with a configuration's parser and dictionaries. */
  <C extends Config<string>, Q extends Text<string>>(
    config: C,
    query: Q,
  ): Expr<NullIf<TypeOf<C> | TypeOf<Q>, TsQuery>, TablesOf<C> | TablesOf<Q> | PostgresOnly>;
};

const queryBuilder =
  (name: string): QueryBuilder =>
  (...args: ReadonlyArray<Config<string>>) =>
    // SAFETY: the implementation takes the arguments the overloads accept: text, or a configuration
    // and text.
    make(
      args.length === 1
        ? call(name, [textNode(Array.getUnsafe(args, 0))])
        : call(name, [configNode(Array.getUnsafe(args, 0)), textNode(Array.getUnsafe(args, 1))]),
      resultOf(Schema.String, ...args),
    ) as any;

/** `websearch_to_tsquery`: what a search box takes, with quotes, `or` and `-`. Never fails to parse. */
export const websearchToTsquery: QueryBuilder = queryBuilder("websearch_to_tsquery");
/** `plainto_tsquery`: every word, ANDed. */
export const plaintoTsquery: QueryBuilder = queryBuilder("plainto_tsquery");
/** `phraseto_tsquery`: the words in order. */
export const phrasetoTsquery: QueryBuilder = queryBuilder("phraseto_tsquery");
/** `to_tsquery`: tsquery syntax (`fat & (rat | cat)`). Fails on malformed input. */
export const toTsquery: QueryBuilder = queryBuilder("to_tsquery");

interface ToTsvector {
  <D extends Text<string>>(
    document: D,
  ): Expr<NullIf<TypeOf<D>, string>, TablesOf<D> | PostgresOnly>;
  <C extends Config<string>, D extends Text<string>>(
    config: C,
    document: D,
  ): Expr<NullIf<TypeOf<C> | TypeOf<D>, string>, TablesOf<C> | TablesOf<D> | PostgresOnly>;
}

/** `to_tsvector`: a document from text, for a `tsvector` column's generated value or a query. */
export const toTsvector: ToTsvector =
  // SAFETY: the implementation takes the arguments `ToTsvector`'s overloads accept: text, or a
  // configuration and text.
  ((...args: ReadonlyArray<Config<string>>) =>
    make(
      args.length === 1
        ? call("to_tsvector", [textNode(Array.getUnsafe(args, 0))])
        : call("to_tsvector", [
            configNode(Array.getUnsafe(args, 0)),
            textNode(Array.getUnsafe(args, 1)),
          ]),
      resultOf(Schema.String, ...args),
    )) as any;

/** `setweight`: label every lexeme of a document with a weight, for `ts_rank`. */
export const setweight = <T extends OrNullable<string>, L extends string>(
  document: Expr<T, L>,
  weight: "A" | "B" | "C" | "D",
): Expr<T, L | PostgresOnly> =>
  make(call("setweight", [document.node, raw(`'${weight}'`)]), resultOf(Schema.String, document));

/**
 * `document @@ query`: the document matches. `document` is a `tsvector`
 * column or `toTsvector(...)`; a text expression is parsed with the default
 * configuration.
 */
export const matches = <
  T extends OrNullable<string>,
  Q extends OrNullable<TsQuery>,
  L extends string,
  R extends string,
>(
  document: Expr<T, L>,
  query: Expr<Q, R>,
): Expr<NullIf<T | Q, boolean>, L | R | PostgresOnly> =>
  make(raw("(", document.node, " @@ ", query.node, ")"), resultOf(SqlBoolean, document, query));

/** Options for `tsRank` and `tsRankCd`. */
export interface RankOptions {
  /** Weights of D, C, B and A lexemes, in that order. Default `[0.1, 0.2, 0.4, 1.0]`. */
  readonly weights?: readonly [number, number, number, number];
  /** `ts_rank`'s normalization bit mask (e.g. `1 | 32`). Default 0. */
  readonly normalization?: number;
}

const rank =
  (name: string) =>
  <T extends OrNullable<string>, Q extends OrNullable<TsQuery>, L extends string, R extends string>(
    document: Expr<T, L>,
    query: Expr<Q, R>,
    options: RankOptions = {},
  ): Expr<NullIf<T | Q, number>, L | R | PostgresOnly> => {
    const args: globalThis.Array<Node> = [];
    if (options.weights) {
      if (options.weights.some((weight) => !Number.isFinite(weight)))
        throw new DeclarationError({ message: `${name}: weights must be finite numbers` });
      args.push(raw(`'{${options.weights.join(",")}}'::float4[]`));
    }
    args.push(document.node, query.node);
    if (options.normalization !== undefined) {
      if (!Number.isInteger(options.normalization) || options.normalization < 0)
        throw new DeclarationError({
          message: `${name}: normalization must be a non-negative integer`,
        });
      args.push(raw(String(options.normalization)));
    }
    return number(call(name, args), document, query);
  };

/** `ts_rank`: how often the query's lexemes appear in the document. */
export const tsRank = rank("ts_rank");
/** `ts_rank_cd`: cover density, which also rewards matching lexemes close together. */
export const tsRankCd = rank("ts_rank_cd");

/**
 * `ts_headline`: an excerpt of `document` with the query's matches marked.
 * `options` is `ts_headline`'s option string (`"MaxWords=20, StartSel=<b>"`).
 */
export const tsHeadline = <
  C extends Config<string>,
  D extends Text<string>,
  Q extends OrNullable<TsQuery>,
  R extends string,
>(
  config: C,
  document: D,
  query: Expr<Q, R>,
  options?: string,
): Expr<NullIf<TypeOf<C> | TypeOf<D> | Q, string>, TablesOf<C> | TablesOf<D> | R | PostgresOnly> =>
  make(
    call("ts_headline", [
      configNode(config),
      textNode(document),
      query.node,
      ...(options === undefined ? [] : [param(options, Schema.String)]),
    ]),
    resultOf(Schema.String, config, document, query),
  );

// ---------------------------------------------------------------------------
// Trigram similarity (pg_trgm)
// ---------------------------------------------------------------------------

type TextPair = <A extends Text<string>, B extends Text<string>>(
  a: A,
  b: B,
) => Expr<NullIf<TypeOf<A> | TypeOf<B>, number>, TablesOf<A> | TablesOf<B> | PostgresOnly>;

const textPair =
  (name: string): TextPair =>
  (firstValue, secondValue) =>
    number(call(name, [textNode(firstValue), textNode(secondValue)]), firstValue, secondValue);

/** `similarity`: from 0 (no trigram shared) to 1 (the same trigrams). */
export const similarity: TextPair = textPair("similarity");
/** `word_similarity`: how well `a` matches some run of whole words in `b`. */
export const wordSimilarity: TextPair = textPair("word_similarity");

type TextMatch = <A extends Text<string>, B extends Text<string>>(
  a: A,
  b: B,
) => Expr<NullIf<TypeOf<A> | TypeOf<B>, boolean>, TablesOf<A> | TablesOf<B> | PostgresOnly>;

const textMatch =
  (op: string): TextMatch =>
  (firstValue, secondValue) =>
    make(
      raw("(", textNode(firstValue), ` ${op} `, textNode(secondValue), ")"),
      resultOf(SqlBoolean, firstValue, secondValue),
    );

/**
 * `a % b`: `similarity(a, b)` is above `pg_trgm.similarity_threshold`
 * (default 0.3). Unlike the function, it can use a trigram index.
 */
export const similar: TextMatch = textMatch("%");
/** `a <% b`: `word_similarity(a, b)` is above `pg_trgm.word_similarity_threshold` (default 0.6). */
export const wordSimilar: TextMatch = textMatch("<%");

// ---------------------------------------------------------------------------
// Vector distance (pgvector)
// ---------------------------------------------------------------------------

/**
 * A vector argument: an expression, or a value bound as a parameter of the
 * other operand's type (`vector`, `halfvec` or `sparsevec`).
 */
export type VectorOperand<R extends string> =
  | Expr<OrNullable<ReadonlyArray<number> | SparseVector>, R>
  | ReadonlyArray<number>
  | SparseVector;

/** A sparse vector (see `Pgvector.sparsevec`). */
interface SparseVector {
  readonly dimensions: number;
  readonly values: Readonly<Record<number, number>>;
}

type Distance = <
  T extends OrNullable<ReadonlyArray<number> | SparseVector>,
  L extends string,
  V extends VectorOperand<string>,
>(
  left: Expr<T, L>,
  right: V,
) => Expr<NullIf<T | TypeOf<V>, number>, L | TablesOf<V> | PostgresOnly>;

/** The pgvector type of `left` (a `halfvec` column's is `halfvec`), to cast a value to. */
const vectorType = (left: AnyExpr): string =>
  // SAFETY: a vector expression carries its type in `vectorType` and a column its SQL type in
  // `config.sqlType`; reading an absent one is `undefined`.
  (
    (left as { readonly vectorType?: string }).vectorType ??
    // SAFETY: a column carries its SQL type in `config.sqlType`; reading an absent one is
    // `undefined`.
    (left as { readonly config?: { readonly sqlType?: string } }).config?.sqlType ??
    "vector"
  ).replace(/\(.*$/, "");

const vectorNode = (left: AnyExpr, right: VectorOperand<string>): Node =>
  isExpr(right) ? right.node : raw(bindTo(left, right), `::${vectorType(left)}`);

const distance =
  (op: string): Distance =>
  (left, right) =>
    number(raw("(", left.node, ` ${op} `, vectorNode(left, right), ")"), left, right);

/** `<->`: Euclidean (L2) distance. */
export const l2Distance: Distance = distance("<->");
/** `<=>`: cosine distance, from 0 (same direction) to 2. */
export const cosineDistance: Distance = distance("<=>");
/** `<#>`: the negative inner product, so that smaller is closer, as `orderBy` wants. */
export const negativeInnerProduct: Distance = distance("<#>");
/** `<+>`: taxicab (L1) distance. pgvector 0.7 and later. */
export const l1Distance: Distance = distance("<+>");
