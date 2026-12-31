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
export const optionsSql = (
  sequenceDefinition: SequenceDefinition,
  before?: SequenceDefinition,
): string => optionClauses(sequenceDefinition, before).join(" ");

/**
 * Each option as its own clause. With `before`, only the changed ones, and
 * options that were set and are now left out go back to the default.
 */
export const optionClauses = (
  sequenceDefinition: SequenceDefinition,
  before?: SequenceDefinition,
): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const changed = (key: keyof SequenceDefinition) =>
    before === undefined || before[key] !== sequenceDefinition[key];
  if (changed("as") && (sequenceDefinition.as !== undefined || before !== undefined))
    out.push(`AS ${sequenceDefinition.as ?? "bigint"}`);
  if (changed("increment") && (sequenceDefinition.increment !== undefined || before !== undefined))
    out.push(`INCREMENT BY ${sequenceDefinition.increment ?? "1"}`);
  if (changed("minValue")) {
    if (sequenceDefinition.minValue !== undefined)
      out.push(`MINVALUE ${sequenceDefinition.minValue}`);
    else if (before !== undefined) out.push("NO MINVALUE");
  }
  if (changed("maxValue")) {
    if (sequenceDefinition.maxValue !== undefined)
      out.push(`MAXVALUE ${sequenceDefinition.maxValue}`);
    else if (before !== undefined) out.push("NO MAXVALUE");
  }
  if (changed("start") && sequenceDefinition.start !== undefined)
    out.push(`START WITH ${sequenceDefinition.start}`);
  if (changed("cache") && (sequenceDefinition.cache !== undefined || before !== undefined))
    out.push(`CACHE ${sequenceDefinition.cache ?? "1"}`);
  if (changed("cycle") && (sequenceDefinition.cycle !== undefined || before !== undefined))
    out.push(sequenceDefinition.cycle ? "CYCLE" : "NO CYCLE");
  return out;
};
