/**
 * Composite types (`CREATE TYPE name AS (...)`): a row as one value, typed
 * field by field.
 *
 *     const address = Composite.make("address", {
 *       street: Column.text(),
 *       city: Column.text(),
 *       postcode: Column.integer().nullable(),
 *     })
 *     const people = Table.make("people", { id: Column.integer(), home: Column.compositeOf(address) })
 *     // home: { street: string; city: string; postcode: number | null }
 *
 * Values travel as Postgres's text form of a row (`("1 Main St",Melbourne,3000)`),
 * each field converted with its column's codec. Compare one with
 * `Composite.value(type, v)`, which casts the parameter. The migrator adds,
 * drops and retypes fields in place (`ALTER TYPE ... ADD / DROP / ALTER
 * ATTRIBUTE`); Postgres refuses to retype a field of a type a column uses.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import * as Option from "effect/Option";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { Dialect, Expr, SchemaObject } from "@thomasfosterau/effect-orm";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import { Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import type { AnyCodec, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { nullable } from "@thomasfosterau/effect-orm/Expr";
import { defined } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";

type AnyBuilder = ColumnBuilder<AnyCodec, boolean, boolean, boolean, boolean>;

/** The fields of a composite type, by name. */
export type Fields = { readonly [name: string]: AnyBuilder };

type FieldType<B> =
  B extends ColumnBuilder<infer S, infer NN, any, any, any>
    ? NN extends true
      ? S["Type"]
      : Option.Option<S["Type"]>
    : never;

/** A composite value: its fields, decoded. */
export type Value<F extends Fields> = { readonly [K in keyof F]: FieldType<F[K]> };

export interface CompositeDefinition {
  /** Each field: its name and SQL type, in order. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
}

export interface Composite<F extends Fields> extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly namespace?: string;
  readonly fields: F;
  /** The codec of its values, from Postgres's text form. */
  readonly codec: Schema.Codec<Value<F>, string, never, never>;
}

const invalid = (message: string, actual: unknown) =>
  new SchemaIssue.InvalidValue({ message }, actual);

/** Split a row's text form into its fields' texts (`none` for NULL). */
export const parseRow = (text: string): Option.Option<ReadonlyArray<Option.Option<string>>> => {
  if (text[0] !== "(" || text[text.length - 1] !== ")") return Option.none();
  const out: globalThis.Array<Option.Option<string>> = [];
  const end = text.length - 1;
  let i = 1;
  for (;;) {
    // One field starts at i and runs to the next top-level "," or the closing ")".
    if (i === end || text[i] === ",") {
      out.push(Option.none());
    } else {
      let value = "";
      if (text[i] === '"') {
        i++;
        for (;;) {
          if (i >= end) return Option.none();
          const c = text.charAt(i);
          if (c === "\\") {
            value += text[i + 1] ?? "";
            i += 2;
          } else if (c === '"') {
            if (text[i + 1] === '"') {
              value += '"';
              i += 2;
            } else {
              i++;
              break;
            }
          } else {
            value += c;
            i++;
          }
        }
      } else {
        while (i < end && text[i] !== ",") value += text[i++];
      }
      out.push(Option.some(value));
    }
    if (i === end) return Option.some(out);
    if (text[i] !== ",") return Option.none();
    i++;
  }
};

/** A row's text form from its fields' texts (`none` for NULL). */
export const formatRow = (fields: ReadonlyArray<Option.Option<string>>): string =>
  `(${fields
    .map((f) =>
      Option.match(f, {
        onNone: () => "",
        onSome: (t) => `"${t.replaceAll("\\", "\\\\").replaceAll('"', '""')}"`,
      }),
    )
    .join(",")})`;

const hex = (bytes: Uint8Array) =>
  `\\x${globalThis.Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;

const isJson = (sqlType: string) => /^jsonb?$/i.test(sqlType);
const decodeJsonText = SchemaParser.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** A field's text as a driver would give its value, by its SQL type (JSON aside). */
const fromText = (sqlType: string, text: string): string | number | boolean | Uint8Array => {
  const t = sqlType.toLowerCase();
  if (t === "boolean" || t === "bool") return text === "t" || text === "true";
  if (/^(smallint|integer|int|int2|int4|real|float4|float8|double precision)$/.test(t))
    return Number(text);
  if (t === "bytea" && text.startsWith("\\x")) {
    const out = new Uint8Array((text.length - 2) / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 + i * 2, 4 + i * 2), 16);
    return out;
  }
  return text;
};

/** A driver value as a field's text. */
const toText = (value: unknown): string =>
  value instanceof Date
    ? value.toISOString()
    : value instanceof Uint8Array
      ? hex(value)
      : Predicate.isBoolean(value)
        ? value
          ? "t"
          : "f"
        : Predicate.isObjectOrArray(value)
          ? jsonText(value)
          : String(value);

const fieldCodec = (b: AnyBuilder): AnyCodec => (b.config.notNull ? b.schema : nullable(b.schema));

const codecFor = <F extends Fields>(name: string, fields: F) => {
  const entries = Record.toEntries(fields);
  // SAFETY: the struct of the fields' decoded types decodes and encodes `Value<F>`.
  const typeSchema = Schema.Struct(
    Record.fromEntries(entries.map(([k, b]) => [k, Schema.toType(fieldCodec(b))])),
  ) as Schema.Codec<Value<F>, Value<F>, never, never>;
  // SAFETY: the text form decodes to `Value<F>` through the struct above.
  return Schema.String.pipe(
    Schema.decodeTo(
      typeSchema,
      SchemaTransformation.transformEffect({
        decode: (text: string) => {
          const parsed = parseRow(text);
          if (Option.isNone(parsed) || parsed.value.length !== entries.length) {
            return Effect.fail(invalid(`Expected a ${name}`, text));
          }
          const parts = parsed.value;
          return Effect.map(
            Effect.forEach(
              entries,
              ([, b], i) => {
                const decode = SchemaParser.decodeUnknownEffect(fieldCodec(b));
                return Option.match(Option.flatten(Array.get(parts, i)), {
                  onNone: () => decode(null),
                  onSome: (part) =>
                    isJson(b.config.sqlType)
                      ? Effect.flatMap(decodeJsonText(part), decode)
                      : decode(fromText(b.config.sqlType, part)),
                });
              },
              { concurrency: 1 },
            ),
            // SAFETY: the values are the fields' values, in the fields' order.
            (values) => Record.fromEntries(entries.map(([k], i) => [k, values[i]])) as Value<F>,
          );
        },
        encode: (value: Value<F>) =>
          Effect.map(
            Effect.forEach(
              entries,
              // SAFETY: the value is a `Value<F>`, a record of the fields.
              ([k, b]) => SchemaParser.encodeUnknownEffect(fieldCodec(b))((value as MutableRow)[k]),
              { concurrency: 1 },
            ),
            (encoded) => formatRow(encoded.map((v) => Option.map(Option.fromNullishOr(v), toText))),
          ),
      }),
    ),
  ) as Schema.Codec<Value<F>, string, never, never>;
};

export const make = <const F extends Fields>(
  name: string,
  fields: F,
  options?: { readonly namespace?: string },
): Composite<F> =>
  // SAFETY: the schema object is the composite type, with its codec and fields, as `Composite<F>`
  // states.
  SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "composite",
      name,
      namespace: options?.namespace,
      snapshot: (ctx) => ({
        dependsOn: Record.values(fields).flatMap((b) => b.config.dependsOn.map(ctx.keyOf)),
        definition: {
          fields: Record.toEntries(fields).map(([k, b]) => [k, b.config.sqlType] as const),
        } satisfies CompositeDefinition,
      }),
    }),
    { name, namespace: options?.namespace, fields, codec: codecFor(name, fields) },
  ) as Composite<F>;

/**
 * A composite value as a typed expression, `CAST($1 AS type)`: for
 * comparisons and function arguments, where Postgres cannot tell a bare
 * parameter's row type. Inserts and updates take plain values.
 *
 *     db.select().from(people).where(eq(people.home, Composite.value(address, home)))
 */
export const value = <F extends Fields>(
  type: Composite<F>,
  v: Value<F>,
): Expr.Expr<Value<F>, PostgresOnly> =>
  Expr.make(
    Expr.raw(
      "CAST(",
      // SAFETY: the type's codec encodes its values.
      Expr.param(v, type.codec as AnyCodec),
      ` AS ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(type.namespace), type.name)})`,
    ),
    type.codec,
  );

const q = Dialect.postgres.quote;
const qn = (o: Snapshot.ObjectSnapshot) =>
  Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(o.namespace), o.name);

/** The migrator's renderer for `composite` objects. */
export const kinds = {
  composite: Migration.kind<CompositeDefinition>({
    create: (o) => [
      `CREATE TYPE ${qn(o)} AS (${o.definition.fields.map(([k, t]) => `${q(k)} ${t}`).join(", ")})`,
    ],
    drop: (o) => [`DROP TYPE IF EXISTS ${qn(o)}`],
    // Postgres refuses to change the type of a field a column stores, so only a drop loses values.
    losses: (before, after) => {
      const names = HashSet.fromIterable(after.definition.fields.map(([k]) => k));
      return before.definition.fields
        .filter(([k]) => !HashSet.has(names, k))
        .map(([k]) => `drop field ${k} of composite ${after.name}`);
    },
    // Fields are changed in place, so the columns of this type stay.
    replace: (before, after) => {
      const b = HashMap.fromIterable(before.definition.fields);
      const a = after.definition.fields;
      const names = HashSet.fromIterable(a.map(([k]) => k));
      const actions = [
        ...before.definition.fields
          .filter(([k]) => !HashSet.has(names, k))
          .map(([k]) => `DROP ATTRIBUTE ${q(k)}`),
        ...a.flatMap(([k, t]) =>
          Option.match(HashMap.get(b, k), {
            onNone: () => [`ADD ATTRIBUTE ${q(k)} ${t}`],
            onSome: (was) => (was !== t ? [`ALTER ATTRIBUTE ${q(k)} TYPE ${t} CASCADE`] : []),
          }),
        ),
      ];
      return Option.some(
        Array.isReadonlyArrayNonEmpty(actions)
          ? [`ALTER TYPE ${qn(after)} ${actions.join(", ")} CASCADE`]
          : [],
      );
    },
  }),
} satisfies globalThis.Record<string, Migration.KindRenderer>;
