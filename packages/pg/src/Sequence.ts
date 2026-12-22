/**
 * Postgres sequences: `CREATE SEQUENCE`, declared like a table.
 *
 *     const orderNo = Sequence.make("order_no", { start: 1000, increment: 10 })
 *
 *     const orders = Table.make("orders", {
 *       no: Column.bigint().defaultSql(Sequence.nextvalDefault(orderNo)),
 *     })
 *
 *     const app = Database.make("app", orderNo, orders)
 *
 * `nextvalDefault` makes the column's table depend on the sequence, so the
 * migrator creates the sequence first. In queries, `Postgres.nextval`,
 * `currval`, `setval` and `lastval` read and move it. The migrator changes a
 * sequence's options in place (`ALTER SEQUENCE`); changing `start` sets the
 * value a later `RESTART` goes back to, not the current value.
 *
 * For a column's own sequence, an identity column (`.identity(...)`) is
 * usually simpler: Postgres recommends it over `serial`.
 */
import { Dialect, SchemaObject, Snapshot } from "@thomasfosterau/effect-orm";
import * as Option from "effect/Option";
import type { SequenceOptions, SqlDefault } from "@thomasfosterau/effect-orm/Column";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";

export type { SequenceOptions };

/** The integer type a sequence counts in. */
export type SequenceType = "smallint" | "integer" | "bigint";

export interface Options extends SequenceOptions {
  /** `AS smallint | integer | bigint`. Postgres's default is `bigint`. */
  readonly as?: SequenceType;
  /** The Postgres schema the sequence lives in, if not the default one. */
  readonly namespace?: string;
}

export interface Sequence extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly namespace?: string;
  readonly options: Options;
}

export interface SequenceDefinition extends Snapshot.SequenceOptionsSnapshot {
  readonly as?: SequenceType;
}

export const make = (name: string, options: Options = {}): Sequence =>
  SchemaObject.make(
    definedKeys({
      kind: "sequence",
      name,
      namespace: options.namespace,
      snapshot: () => ({
        dependsOn: [],
        definition: {
          ...definedKeys({ as: options.as }),
          ...Snapshot.sequenceOptions(options),
        } satisfies SequenceDefinition,
      }),
    }),
    definedKeys({ name, namespace: options.namespace, options }),
  );

/** The sequence's name as a SQL string literal, which Postgres reads as a `regclass`. */
export const regclass = (sequence: Sequence): string =>
  Dialect.postgres.literal(
    Dialect.quoteQualified(
      Dialect.postgres,
      Option.fromUndefinedOr(sequence.namespace),
      sequence.name,
    ),
  );

/**
 * `nextval('sequence')` as a column default, which needs the sequence:
 *
 *     no: Column.bigint().defaultSql(Sequence.nextvalDefault(orderNo))
 */
export const nextvalDefault = (sequence: Sequence): SqlDefault => ({
  sql: `nextval(${regclass(sequence)})`,
  dependsOn: [sequence],
});

/** The options of `CREATE SEQUENCE` and `ALTER SEQUENCE` (and an identity's sequence). */
export const optionsSql = (o: SequenceDefinition, before?: SequenceDefinition): string =>
  optionClauses(o, before).join(" ");

/**
 * Each option as its own clause. With `before`, only the changed ones, and
 * options that were set and are now left out go back to the default.
 */
export const optionClauses = (
  o: SequenceDefinition,
  before?: SequenceDefinition,
): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const changed = (k: keyof SequenceDefinition) => before === undefined || before[k] !== o[k];
  if (changed("as") && (o.as !== undefined || before !== undefined))
    out.push(`AS ${o.as ?? "bigint"}`);
  if (changed("increment") && (o.increment !== undefined || before !== undefined))
    out.push(`INCREMENT BY ${o.increment ?? "1"}`);
  if (changed("minValue")) {
    if (o.minValue !== undefined) out.push(`MINVALUE ${o.minValue}`);
    else if (before !== undefined) out.push("NO MINVALUE");
  }
  if (changed("maxValue")) {
    if (o.maxValue !== undefined) out.push(`MAXVALUE ${o.maxValue}`);
    else if (before !== undefined) out.push("NO MAXVALUE");
  }
  if (changed("start") && o.start !== undefined) out.push(`START WITH ${o.start}`);
  if (changed("cache") && (o.cache !== undefined || before !== undefined))
    out.push(`CACHE ${o.cache ?? "1"}`);
  if (changed("cycle") && (o.cycle !== undefined || before !== undefined))
    out.push(o.cycle ? "CYCLE" : "NO CYCLE");
  return out;
};
