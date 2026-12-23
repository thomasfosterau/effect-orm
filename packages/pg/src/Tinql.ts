/**
 * TINQL, the query language of PlanetScale's TIN search (see `Tin`), built
 * from values instead of strings, so user input is always escaped:
 *
 *     Tinql.and(Tinql.phrase("fuji apple"), Tinql.near(5, "citrus", "melon"), Tinql.not("peel"))
 *     // ("fuji apple" AND (citrus NEAR/5 melon) AND NOT peel)
 *
 *     Tin.search(posts.body, Tinql.allWords(userInput))
 *
 * A plain string where a query is expected is one term, escaped: `"apple"`
 * is the term apple, and `"AND"` the word "and", not the operator. To pass
 * TINQL you wrote yourself, use `Tinql.raw`.
 *
 * Every operator is parenthesized, so nesting never depends on TINQL's
 * precedence rules.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Option from "effect/Option";
import * as HashSet from "effect/HashSet";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";

export const TypeId: unique symbol = Symbol.for("effect-orm-pg/Tinql");

/** A TINQL query. */
export interface Query {
  readonly [TypeId]: typeof TypeId;
  /** The TINQL text. */
  readonly text: string;
}

/** A query, or a string that stands for one escaped term. */
export type Input = Query | string;

const make = (text: string): Query => ({ [TypeId]: TypeId, text });

export const isQuery = <A>(u: A): u is A & Query => Predicate.isObjectOrArray(u) && TypeId in u;

/** TINQL's keywords, which a term must quote to mean the word. */
const keywords = HashSet.fromIterable([
  "AND",
  "OR",
  "NOT",
  "THEN",
  "NEAR",
  "WITHIN",
  "ENCLOSES",
  "ENCLOSED",
  "BY",
  "OVERLAPPING",
  "BEFORE",
  "AFTER",
  "TO",
  "IN",
  "FIRST",
  "LAST",
  "MIDDLE",
  "WORDS",
  "CONTAINS",
  "MATCHES",
  "AT",
  "LEAST",
  "OF",
  "ALL",
]);

/** A word inside a phrase: `"`, `\`, `_`, `[` and `]` escaped. */
const phraseWord = (word: string) => word.replace(/["\\_[\]]/g, "\\$&");

/**
 * One term, matched as a word: `term("apple")`. Text that would not be one
 * bare term (spaces, punctuation TINQL reserves, a keyword) becomes a
 * phrase, which matches the same words.
 */
export const term = (word: string): Query => {
  const trimmed = word.trim();
  // Empty text analyzes to no tokens, which matches nothing (`""` would not parse).
  if (trimmed === "") return make("");
  return /^[^\s()[\]"~^*?\\:/]+$/.test(trimmed) && !HashSet.has(keywords, trimmed)
    ? make(trimmed)
    : make(`"${phraseWord(trimmed)}"`);
};

const of = (input: Input): Query => (isQuery(input) ? input : term(input));

const operands = (inputs: ReadonlyArray<Input>): globalThis.Array<string> =>
  inputs
    .map(of)
    .filter((q) => q.text !== "")
    .map((q) => q.text);

/**
 * TINQL you wrote: used as is. Never pass user input here; build the query
 * with the other functions, which escape it.
 */
export const raw = (text: string): Query => make(text);

/** `*`: every document. */
export const all: Query = make("*");

/**
 * `"a b c"`: the words in order, side by side. `slop` allows up to that many
 * extra words between them (`"a b"~2`). `Option.none()` in `words` is one word of
 * any kind (`_`), and an array is a choice of words at that position.
 */
export const phrase = (
  words: string | ReadonlyArray<string | Option.Option<string> | ReadonlyArray<string>>,
  options?: { readonly slop?: number },
): Query => {
  const parts = (Predicate.isString(words) ? words.trim().split(/\s+/) : words).map((w) =>
    Option.isOption(w)
      ? Option.match(w, { onNone: () => "_", onSome: phraseWord })
      : Predicate.isString(w)
        ? phraseWord(w)
        : `[${w.map(phraseWord).join(" ")}]`,
  );
  return make(`"${parts.join(" ")}"${options?.slop !== undefined ? `~${int(options.slop)}` : ""}`);
};

const int = (n: number): string => {
  if (!Number.isInteger(n) || n < 0)
    throw new DeclarationError({ message: `TINQL: expected a whole number, got ${n}` });
  return String(n);
};

const num = (n: number, min: number, max: number): string => {
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new DeclarationError({
      message: `TINQL: expected a number in [${min}..${max}], got ${n}`,
    });
  }
  return String(n);
};

/** Escape a wildcard pattern's text, keeping its `*` and `?`. */
const pattern = (text: string) => text.replace(/[\s()[\]"~^\\:/]/g, "\\$&");

/** `appl*`: a term starting with `prefix`. */
export const prefix = (start: string): Query => make(`${pattern(start).replace(/[*?]/g, "\\$&")}*`);

/** A wildcard term: `*` is any run of characters and `?` one, as in `p?ach` or `*house`. */
export const wildcard = (text: string): Query => make(pattern(text));

/**
 * `term~N`: within `distance` edits of `word` (start at 2). `prefixLength`
 * locks the first characters: 1 by default, 0 to allow a different first letter.
 */
export const fuzzy = (
  word: string,
  distance: number,
  options?: { readonly prefixLength?: number },
): Query => {
  const t = term(word).text;
  if (t.startsWith(`"`))
    throw new DeclarationError({ message: `TINQL: fuzzy needs one word, got ${jsonText(word)}` });
  return make(
    `${t}~${options?.prefixLength !== undefined ? `${int(options.prefixLength)}:` : ""}${int(distance)}`,
  );
};

/** `MATCHES regex`: a whole term matching a regular expression (not case or accent folded). */
export const matches = (regex: string): Query => make(`MATCHES ${regex.replace(/\s/g, "\\$&")}`);

/** `a TO b`: terms in the dictionary between `from` and `to`, inclusive. `Option.none()` leaves a bound open. */
const end = (bound: Option.Option<string>) =>
  Option.match(bound, { onNone: () => "*", onSome: (b) => term(b).text });

export const range = (from: Option.Option<string>, to: Option.Option<string>): Query => {
  return make(`(${end(from)} TO ${end(to)})`);
};

/** `q^N`: weigh a query's matches by `factor` in the score (from 0 to 10000). */
export const boost = (query: Input, factor: number): Query =>
  make(`(${of(query).text})^${num(factor, 0, 10000)}`);

const join = (op: string, inputs: ReadonlyArray<Input>): Query => {
  const parts = operands(inputs);
  return Array.isReadonlyArrayEmpty(parts)
    ? make("")
    : parts.length === 1
      ? make(Array.getUnsafe(parts, 0))
      : make(`(${parts.join(` ${op} `)})`);
};

/** `a AND b`: every query matches. Pass `not(...)` among them to exclude. */
export const and = (...queries: ReadonlyArray<Input | Not>): Query => {
  const positive = queries.filter((q): q is Input => !isNot(q));
  const negative = queries.filter(isNot);
  const base = join("AND", positive).text;
  if (Array.isReadonlyArrayEmpty(negative)) return make(base);
  if (base === "")
    throw new DeclarationError({ message: "TINQL: NOT needs something to exclude from" });
  return make(`(${base}${negative.map((n) => ` AND NOT ${of(n.query).text}`).join("")})`);
};

/** `a OR b`: any query matches. */
export const or = (...queries: ReadonlyArray<Input>): Query => join("OR", queries);

const NotTypeId: unique symbol = Symbol.for("effect-orm-pg/Tinql/Not");

/** An exclusion, for `and`: TINQL has no standalone NOT. */
export interface Not {
  readonly [NotTypeId]: typeof NotTypeId;
  readonly query: Input;
}

const isNot = (u: unknown): u is Not => Predicate.isObjectOrArray(u) && NotTypeId in u;

/** Exclude documents matching `query`, inside `and(...)`: `and("apple", not("peel"))`. */
export const not = (query: Input): Not => ({ [NotTypeId]: NotTypeId, query });

/** `[a b c]`: any of the alternatives. */
export const anyOf = (...queries: ReadonlyArray<Input>): Query =>
  make(`[${operands(queries).join(" ")}]`);

/** `ALL OF [a b c]`: every alternative. */
export const allOf = (...queries: ReadonlyArray<Input>): Query =>
  make(`ALL OF [${operands(queries).join(" ")}]`);

/** `AT LEAST N OF [...]`, or `AT LEAST N% OF [...]` with `{ percent: N }`. */
export const atLeast = (
  count: number | { readonly percent: number },
  ...queries: ReadonlyArray<Input>
): Query =>
  make(
    `AT LEAST ${Predicate.isNumber(count) ? int(count) : `${num(count.percent, 0, 100)}%`} OF [${operands(queries).join(" ")}]`,
  );

/** Every word of free text (typically a search box), as terms: `allWords("fuji apple")` is `fuji AND apple`. */
export const allWords = (text: string): Query => and(...text.split(/\s+/).filter((w) => w !== ""));

/** Any word of free text, as terms. */
export const anyWords = (text: string): Query => or(...text.split(/\s+/).filter((w) => w !== ""));

const binary = (a: Input, op: string, b: Input): Query =>
  make(`(${of(a).text} ${op} ${of(b).text})`);

/** `a NEAR/N b`: within `distance` extra words of each other, in either order. */
export const near = (distance: number, a: Input, b: Input): Query =>
  binary(a, `NEAR/${int(distance)}`, b);

/**
 * `a THEN/N b`: `a`, then `b` within `distance` extra words. (Not named
 * `then`: a module exporting `then` is awaited as a promise.)
 */
export const followedBy = (distance: number, a: Input, b: Input): Query =>
  binary(a, `THEN/${int(distance)}`, b);

/** `q WITHIN N`: the match spans at most `width` words. */
export const within = (query: Input, width: number): Query =>
  make(`(${of(query).text} WITHIN ${int(width)})`);

/** `a ENCLOSES b`: matches of `a` that contain a match of `b`. */
export const encloses = (a: Input, b: Input): Query => binary(a, "ENCLOSES", b);
/** `a NOT ENCLOSES b`. */
export const notEncloses = (a: Input, b: Input): Query => binary(a, "NOT ENCLOSES", b);
/** `a ENCLOSED BY b`: matches of `a` inside a match of `b`. */
export const enclosedBy = (a: Input, b: Input): Query => binary(a, "ENCLOSED BY", b);
/** `a NOT ENCLOSED BY b`. */
export const notEnclosedBy = (a: Input, b: Input): Query => binary(a, "NOT ENCLOSED BY", b);
/** `a OVERLAPPING b`: matches of `a` sharing a position with a match of `b`. */
export const overlapping = (a: Input, b: Input): Query => binary(a, "OVERLAPPING", b);
/** `a NOT OVERLAPPING b`. */
export const notOverlapping = (a: Input, b: Input): Query => binary(a, "NOT OVERLAPPING", b);
/** `a BEFORE b`: matches of `a` starting before a match of `b`. */
export const before = (a: Input, b: Input): Query => binary(a, "BEFORE", b);
/** `a AFTER b`: matches of `a` starting after a match of `b`. */
export const after = (a: Input, b: Input): Query => binary(a, "AFTER", b);

/** Where in the document a match must be. */
export type Position =
  | { readonly first: number }
  | { readonly firstPercent: number }
  | { readonly last: number }
  | { readonly lastPercent: number }
  | { readonly middlePercent: number }
  | { readonly words: readonly [from: number, to: number] };

/**
 * `q IN FIRST N WORDS` and friends: matches in part of the document.
 * `{ words: [x, y] }` is 0-based and inclusive.
 */
export const inPosition = (query: Input, position: Position): Query => {
  const where =
    "first" in position
      ? `FIRST ${int(position.first)} WORDS`
      : "firstPercent" in position
        ? `FIRST ${num(position.firstPercent, 0, 100)}%`
        : "last" in position
          ? `LAST ${int(position.last)} WORDS`
          : "lastPercent" in position
            ? `LAST ${num(position.lastPercent, 0, 100)}%`
            : "middlePercent" in position
              ? `MIDDLE ${num(position.middlePercent, 0, 100)}%`
              : `WORDS ${int(position.words[0])} TO ${int(position.words[1])}`;
  return make(`(${of(query).text} IN ${where})`);
};

/** The TINQL text of a query or term. */
export const render = (input: Input): string => of(input).text;
