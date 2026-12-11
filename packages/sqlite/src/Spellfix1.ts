/**
 * spellfix1: spelling suggestions from a vocabulary, by edit distance and
 * phonetics. A loadable extension from SQLite's source tree
 * (`ext/misc/spellfix.c`), loaded as the `spellfix` library from the
 * system's library path or from `Spellfix1.extension.with(path)`.
 *
 *     const spellfix = Spellfix1.extension
 *     const vocabulary = spellfix.table("vocabulary")
 *     const app = Database.make("app", spellfix, vocabulary)
 *
 *     db.insert(vocabulary).values([{ word: "kennel" }, { word: "kernel" }])
 *     db.select({ word: vocabulary.word, distance: vocabulary.distance })
 *       .from(vocabulary)
 *       .where(spellfix.match(vocabulary, "kernal", { top: 5 }))
 */
import * as Schema from "effect/Schema";
import { Table } from "@thomasfosterau/effect-orm";
import {
  type Expr,
  make,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  SqlInt,
} from "@thomasfosterau/effect-orm/Expr";
import { integer, text } from "./Column.ts";
import * as Extension from "./Extension.ts";
import { call, list, type Num, type TablesOf, type Text } from "./internal/fn.ts";
import * as VirtualTable from "./VirtualTable.ts";

const columns = () => ({
  rowid: integer().autoIncrement(),
  /** A word of the vocabulary. */
  word: text(),
  /** How common the word is; more common words rank higher. */
  rank: integer().default(1),
  /** The language of the word. */
  langid: integer().default(0),
  /** Spell the word as this for phonetic matching, when it isn't pronounced as written. */
  soundslike: text().nullable(),
  /** The edit distance from the query (results only). */
  distance: integer().nullable(),
  /** The match score, lower is better (results only). */
  score: integer().nullable(),
  /** How many characters of the query the word matched (results only). */
  matchlen: integer().nullable(),
  /** The phonetic hash of the word. */
  phonehash: text().nullable(),
});

type Columns = ReturnType<typeof columns>;

type TableFn = <const Name extends string>(
  name: Name,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, Columns>, "spellfix1">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name) =>
    VirtualTable.make(name, {
      extension,
      module: "spellfix1",
      columns: columns(),
      args: [],
      copyColumns: ["word", "rank", "langid"],
      rowid: true,
    }) as never;

export interface MatchOptions {
  /** The most suggestions to return. 20 by default. */
  readonly top?: number | undefined;
  /** How widely to search, 1 to 4: larger is slower and finds more. */
  readonly scope?: number | undefined;
  /** Only suggestions in this language. */
  readonly langid?: number | undefined;
}

/** The words of the vocabulary that `word` may be a misspelling of, best first. */
export const match = <T extends Table.AnyTable, W extends Text>(
  table: T,
  word: W,
  options: MatchOptions = {},
): Predicate<Table.Name<T> | TablesOf<W>> => {
  const t = Table.meta(table).name;
  const col = (name: string) => ({ _tag: "Column" as const, table: t, name });
  const extra = (name: string, value: number | undefined) =>
    value === undefined ? [] : [" AND ", col(name), " = ", param(value, Schema.Number)];
  return make(
    raw(
      "(",
      col("word"),
      " MATCH ",
      list([word]),
      ...extra("top", options.top),
      ...extra("scope", options.scope),
      ...extra("langid", options.langid),
      ")",
    ),
    SqlBoolean,
  );
};

/** `editdist3(a, b)`: the edit distance between two words, with the default costs. */
export const editdist3 = <A extends Text, B extends Text>(
  a: A,
  b: B,
  langid?: Num,
): Expr<number | null, TablesOf<A> | TablesOf<B>> =>
  make(call("editdist3", langid === undefined ? [a, b] : [a, b, langid]), Schema.NullOr(SqlInt));

/** `spellfix1_phonehash(x)`: the phonetic hash spellfix1 matches by. */
export const phonehash = <X extends Text>(x: X): Expr<string | null, TablesOf<X>> =>
  make(call("spellfix1_phonehash", [x]), Schema.NullOr(Schema.String));

/** `spellfix1_translit(x)`: `x` transliterated to ASCII. */
export const translit = <X extends Text>(x: X): Expr<string | null, TablesOf<X>> =>
  make(call("spellfix1_translit", [x]), Schema.NullOr(Schema.String));

/** `spellfix1_scriptcode(x)`: the ISO 15924 code of `x`'s script (215 Latin, 220 Cyrillic, 200 Greek). */
export const scriptcode = <X extends Text>(x: X): Expr<number | null, TablesOf<X>> =>
  make(call("spellfix1_scriptcode", [x]), Schema.NullOr(SqlInt));

/** What `Spellfix1.extension` brings: its table and functions. */
export interface Members {
  /** A spellfix1 virtual table: a vocabulary to suggest words from. */
  readonly table: TableFn;
  readonly match: typeof match;
  readonly editdist3: typeof editdist3;
  readonly phonehash: typeof phonehash;
  readonly translit: typeof translit;
  readonly scriptcode: typeof scriptcode;
}

/** spellfix1, loaded as the `spellfix` library. */
export const extension: Extension.Extension<"spellfix1", never, Members> = Extension.make(
  "spellfix1",
  {
    load: "spellfix",
    members: (extension): Members => ({
      table: tableOf(extension),
      match,
      editdist3,
      phonehash,
      translit,
      scriptcode,
    }),
  },
);

/** `Spellfix1.extension.table`. */
export const table: TableFn = extension.table;
