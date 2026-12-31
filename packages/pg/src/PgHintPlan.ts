/**
 * pg_hint_plan: tell the planner how to scan and join, with hints written
 * from declared tables and indexes.
 *
 *     const posts = yield* db
 *       .select()
 *       .from(posts)
 *       .innerJoin(users, eq(posts.authorId, users.id))
 *       .where(eq(users.handle, handle))
 *       .pipe(PgHintPlan.hinted(
 *         PgHintPlan.indexScan(users, usersByHandle),
 *         PgHintPlan.nestLoop(users, posts),
 *         PgHintPlan.leading(users, posts),
 *       ))
 *
 * `hinted` puts `/*+ ... *\/` in front of every statement the effect runs
 * (pg_hint_plan reads the first comment), from effect-orm's builders and
 * raw `effect/sql` alike. Tables are named as the query names them: an
 * alias (`Table.alias`) by its alias.
 *
 * pg_hint_plan is loaded at server start: on PlanetScale, enable it on the
 * cluster first. It needs no `CREATE EXTENSION` unless you use its hint
 * table, so declaring `PgHintPlan.extension` is optional.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Effect from "effect/Effect";
import * as Statement from "effect/sql/Statement";
import { Table } from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import { numericLiteral } from "@thomasfosterau/effect-orm/internal/numeric";

/** The `pg_hint_plan` extension, for its hint table (`hint_plan.hints`). */
export const extension: Extension.Extension<"pg_hint_plan"> = Extension.make("pg_hint_plan");

export const TypeId: unique symbol = Symbol.for("effect-orm-pg/PgHintPlan/Hint");

/** One hint, such as `SeqScan(posts)`. */
export interface Hint {
  readonly [TypeId]: typeof TypeId;
  readonly text: string;
}

/** A table, by the name a query uses for it (its alias, if aliased), or that name. */
export type TableRef = Table.AnyTable | string;
/** An index, by name. */
export type IndexRef = { readonly name: string } | string;

/**
 * Hints live inside a comment, where quoting protects nothing: text that
 * could open or close a comment (Postgres comments nest) is refused rather
 * than stripped, since stripping can itself form a delimiter.
 */
const checked = (text: string): string => {
  if (text.includes("*/") || text.includes("/*")) {
    throw new DeclarationError({
      message: `PgHintPlan: a hint can't contain "/*" or "*/": ${jsonText(text)}`,
    });
  }
  return text;
};

const hint = (text: string): Hint => ({ [TypeId]: TypeId, text: checked(text) });

/** Hint identifiers are quoted when they hold anything but plain characters. */
const ident = (name: string) =>
  /^[A-Za-z_][\w$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;

const tableName = (tableRef: TableRef) =>
  ident(Predicate.isString(tableRef) ? tableRef : Table.meta(tableRef).name);
const indexName = (indexRef: IndexRef) =>
  ident(Predicate.isString(indexRef) ? indexRef : indexRef.name);

const scan =
  (name: string, takesIndexes: boolean) =>
  (table: TableRef, ...indexes: ReadonlyArray<IndexRef>): Hint =>
    hint(
      `${name}(${[tableName(table), ...(takesIndexes ? indexes.map(indexName) : [])].join(" ")})`,
    );

/** `SeqScan(t)`: scan the table sequentially. */
export const seqScan = scan("SeqScan", false);
/** `TidScan(t)`. */
export const tidScan = scan("TidScan", false);
/** `IndexScan(t [indexes])`: an index scan, on one of `indexes` if given. */
export const indexScan = scan("IndexScan", true);
/** `IndexOnlyScan(t [indexes])`. */
export const indexOnlyScan = scan("IndexOnlyScan", true);
/** `BitmapScan(t [indexes])`. */
export const bitmapScan = scan("BitmapScan", true);
/** `NoSeqScan(t)`. */
export const noSeqScan = scan("NoSeqScan", false);
/** `NoTidScan(t)`. */
export const noTidScan = scan("NoTidScan", false);
/** `NoIndexScan(t)`. */
export const noIndexScan = scan("NoIndexScan", false);
/** `NoIndexOnlyScan(t)`. */
export const noIndexOnlyScan = scan("NoIndexOnlyScan", false);
/** `NoBitmapScan(t)`. */
export const noBitmapScan = scan("NoBitmapScan", false);

const join =
  (name: string) =>
  (...tables: ReadonlyArray<TableRef>): Hint => {
    if (tables.length < 2)
      throw new DeclarationError({ message: `${name}: name at least two tables` });
    return hint(`${name}(${tables.map(tableName).join(" ")})`);
  };

/** `NestLoop(a b ...)`: join these tables with a nested loop. */
export const nestLoop = join("NestLoop");
/** `HashJoin(a b ...)`. */
export const hashJoin = join("HashJoin");
/** `MergeJoin(a b ...)`. */
export const mergeJoin = join("MergeJoin");
/** `NoNestLoop(a b ...)`. */
export const noNestLoop = join("NoNestLoop");
/** `NoHashJoin(a b ...)`. */
export const noHashJoin = join("NoHashJoin");
/** `NoMergeJoin(a b ...)`. */
export const noMergeJoin = join("NoMergeJoin");
/** `Memoize(a b ...)`: allow memoizing the inner side of this join. */
export const memoize = join("Memoize");
/** `NoMemoize(a b ...)`. */
export const noMemoize = join("NoMemoize");

/** A join order: tables, or nested pairs (outer, inner) for the shape of the join tree. */
export type Order = TableRef | readonly [Order, Order];

const order = (options: Order): string =>
  // SAFETY: what is left of `Order` after a pair is a table reference.
  globalThis.Array.isArray(options)
    ? `(${order(options[0])} ${order(options[1])})`
    : tableName(options as TableRef);

interface Leading {
  (...tables: ReadonlyArray<TableRef>): Hint;
  (tree: readonly [Order, Order]): Hint;
}

/**
 * `Leading(a b c)`: join in this order. Pass pairs to fix the tree too:
 * `leading([[a, b], c])` is `Leading(((a b) c))`.
 */
export const leading: Leading = (...args: ReadonlyArray<Order>) =>
  // SAFETY: one array argument is a join order pair; otherwise each argument is a table reference.
  args.length === 1 && globalThis.Array.isArray(args[0])
    ? hint(`Leading(${order(args[0] as readonly [Order, Order])})`)
    : hint(`Leading(${args.map((arg) => tableName(arg as TableRef)).join(" ")})`);

/**
 * `Rows(a b #n)`: correct the planner's row estimate for the join of these
 * tables: set it (`{ set: n }`), add, subtract or multiply.
 */
export const rows = (
  tables: ReadonlyArray<TableRef>,
  correction:
    | { readonly set: number }
    | { readonly add: number }
    | { readonly subtract: number }
    | { readonly multiply: number },
): Hint => {
  const character =
    "set" in correction
      ? `#${correction.set}`
      : "add" in correction
        ? `+${correction.add}`
        : "subtract" in correction
          ? `-${correction.subtract}`
          : `*${correction.multiply}`;
  return hint(`Rows(${tables.map(tableName).join(" ")} ${character})`);
};

/** `Parallel(t n soft|hard)`: scan with `workers` parallel workers (0 for none). */
export const parallel = (
  table: TableRef,
  workers: number,
  strength: "soft" | "hard" = "soft",
): Hint => hint(`Parallel(${tableName(table)} ${numericLiteral(workers)} ${strength})`);

const settingValue = /^[A-Za-z0-9_.-]+$/;

/**
 * `Set(name value)`: a planner setting while planning this statement. A
 * string value is a plain word (`64MB`, `off`, `0.5`); anything else throws.
 */
export const set = (name: string, value: string | number | boolean): Hint => {
  const stringText = Predicate.isBoolean(value) ? (value ? "on" : "off") : String(value);
  if (!settingValue.test(stringText)) {
    throw new DeclarationError({
      message: `PgHintPlan.set: ${jsonText(stringText)} is not a plain setting value`,
    });
  }
  return hint(`Set(${ident(name)} ${stringText})`);
};

/** The hint comment for `hints`: `/*+ SeqScan(a) NestLoop(a b) *\/`. Empty for none. */
export const comment = (hints: ReadonlyArray<Hint>): string =>
  Array.isReadonlyArrayEmpty(hints) ? "" : `/*+ ${hints.map((h) => checked(h.text)).join(" ")} */`;

/** Put `hints` in front of every statement `effect` runs. */
export const hinted =
  (...hints: ReadonlyArray<Hint>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const text = comment(hints);
      if (text === "") return yield* effect;
      const previous = yield* Statement.CurrentTransformer;
      const prepend: Statement.Transformer = (self, sql, fiber, span) => {
        const add = (statement: Statement.Statement<unknown>) =>
          sql`${sql.literal(text)} ${statement}`;
        return previous === undefined
          ? Effect.succeed(add(self))
          : Effect.map(previous(self, sql, fiber, span), add);
      };
      return yield* Effect.provideService(effect, Statement.CurrentTransformer, prepend);
    });
