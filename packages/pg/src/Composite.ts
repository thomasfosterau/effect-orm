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
  let index = 1;
  for (;;) {
    // One field starts at i and runs to the next top-level "," or the closing ")".
    if (index === end || text[index] === ",") {
      out.push(Option.none());
    } else {
      let value = "";
      if (text[index] === '"') {
        index++;
        for (;;) {
          if (index >= end) return Option.none();
          const character = text.charAt(index);
          if (character === "\\") {
            value += text[index + 1] ?? "";
            index += 2;
          } else if (character === '"') {
            if (text[index + 1] === '"') {
              value += '"';
              index += 2;
            } else {
              index++;
              break;
            }
          } else {
            value += character;
            index++;
          }
        }
      } else {
        while (index < end && text[index] !== ",") value += text[index++];
      }
      out.push(Option.some(value));
    }
    if (index === end) return Option.some(out);
    if (text[index] !== ",") return Option.none();
    index++;
  }
};

/** A row's text form from its fields' texts (`none` for NULL). */
export const formatRow = (fields: ReadonlyArray<Option.Option<string>>): string =>
  `(${fields
    .map((field) =>
      Option.match(field, {
        onNone: () => "",
        onSome: (text) => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '""')}"`,
      }),
    )
    .join(",")})`;

const hex = (bytes: Uint8Array) =>
  `\\x${globalThis.Array.from(bytes, (index) => index.toString(16).padStart(2, "0")).join("")}`;

const isJson = (sqlType: string) => /^jsonb?$/i.test(sqlType);
const decodeJsonText = SchemaParser.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** A field's text as a driver would give its value, by its SQL type (JSON aside). */
const fromText = (sqlType: string, text: string): string | number | boolean | Uint8Array => {
  const lowerCase = sqlType.toLowerCase();
  if (lowerCase === "boolean" || lowerCase === "bool") return text === "t" || text === "true";
  if (/^(smallint|integer|int|int2|int4|real|float4|float8|double precision)$/.test(lowerCase))
    return Number(text);
  if (lowerCase === "bytea" && text.startsWith("\\x")) {
    const out = new Uint8Array((text.length - 2) / 2);
    for (let index = 0; index < out.length; index++)
      out[index] = parseInt(text.slice(2 + index * 2, 4 + index * 2), 16);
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

const fieldCodec = (anyBuilder: AnyBuilder): AnyCodec =>
  anyBuilder.config.notNull ? anyBuilder.schema : nullable(anyBuilder.schema);

const codecFor = <F extends Fields>(name: string, fields: F) => {
  const entries = Record.toEntries(fields);
  // SAFETY: the struct of the fields' decoded types decodes and encodes `Value<F>`.
  const typeSchema = Schema.Struct(
    Record.fromEntries(
      entries.map(([key, anyBuilder]) => [key, Schema.toType(fieldCodec(anyBuilder))]),
    ),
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
              ([, anyBuilder], index) => {
                const decode = SchemaParser.decodeUnknownEffect(fieldCodec(anyBuilder));
                return Option.match(Option.flatten(Array.get(parts, index)), {
                  onNone: () => decode(null),
                  onSome: (part) =>
                    isJson(anyBuilder.config.sqlType)
                      ? Effect.flatMap(decodeJsonText(part), decode)
                      : decode(fromText(anyBuilder.config.sqlType, part)),
                });
              },
              { concurrency: 1 },
            ),
            // SAFETY: the values are the fields' values, in the fields' order.
            (values) =>
              Record.fromEntries(entries.map(([key], index) => [key, values[index]])) as Value<F>,
          );
        },
        encode: (value: Value<F>) =>
          Effect.map(
            Effect.forEach(
              entries,
              // SAFETY: the value is a `Value<F>`, a record of the fields.
              ([key, anyBuilder]) =>
                SchemaParser.encodeUnknownEffect(fieldCodec(anyBuilder))(
                  (value as MutableRow)[key],
                ),
              { concurrency: 1 },
            ),
            (encoded) =>
              formatRow(
                encoded.map((innerValue) => Option.map(Option.fromNullishOr(innerValue), toText)),
              ),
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
        dependsOn: Record.values(fields).flatMap((anyBuilder) =>
          anyBuilder.config.dependsOn.map(ctx.keyOf),
        ),
        definition: {
          fields: Record.toEntries(fields).map(
            ([key, anyBuilder]) => [key, anyBuilder.config.sqlType] as const,
          ),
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
  innerValue: Value<F>,
): Expr.Expr<Value<F>, PostgresOnly> =>
  Expr.make(
    Expr.raw(
      "CAST(",
      // SAFETY: the type's codec encodes its values.
      Expr.param(innerValue, type.codec as AnyCodec),
      ` AS ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(type.namespace), type.name)})`,
    ),
    type.codec,
  );

const quote = Dialect.postgres.quote;
const qn = (objectSnapshot: Snapshot.ObjectSnapshot) =>
  Dialect.quoteQualified(
    Dialect.postgres,
    Option.fromUndefinedOr(objectSnapshot.namespace),
    objectSnapshot.name,
  );

/** The migrator's renderer for `composite` objects. */
export const kinds = {
  composite: Migration.kind<CompositeDefinition>({
    create: (options) => [
      `CREATE TYPE ${qn(options)} AS (${options.definition.fields.map(([key, text]) => `${quote(key)} ${text}`).join(", ")})`,
    ],
    drop: (options) => [`DROP TYPE IF EXISTS ${qn(options)}`],
    // Postgres refuses to change the type of a field a column stores, so only a drop loses values.
    losses: (before, after) => {
      const names = HashSet.fromIterable(after.definition.fields.map(([key]) => key));
      return before.definition.fields
        .filter(([key]) => !HashSet.has(names, key))
        .map(([key]) => `drop field ${key} of composite ${after.name}`);
    },
    // Fields are changed in place, so the columns of this type stay.
    replace: (before, after) => {
      const iterable = HashMap.fromIterable(before.definition.fields);
      const fields = after.definition.fields;
      const names = HashSet.fromIterable(fields.map(([key]) => key));
      const actions = [
        ...before.definition.fields
          .filter(([key]) => !HashSet.has(names, key))
          .map(([key]) => `DROP ATTRIBUTE ${quote(key)}`),
        ...fields.flatMap(([key, text]) =>
          Option.match(HashMap.get(iterable, key), {
            onNone: () => [`ADD ATTRIBUTE ${quote(key)} ${text}`],
            onSome: (was) =>
              was !== text ? [`ALTER ATTRIBUTE ${quote(key)} TYPE ${text} CASCADE`] : [],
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
