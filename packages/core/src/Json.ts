/**
 * Typed JSON: path access, updates, construction, aggregation and table-valued
 * functions over JSON columns, typed by the column's Effect Schema.
 *
 * A JSON column is declared with a schema (`Pg.Column.jsonb(Profile)`,
 * `Sqlite.Column.json(Profile)`). Every function here follows that schema:
 *
 *     const users = Table.make("users", { profile: Pg.Column.jsonb(Profile) })
 *
 *     Json.get(users.profile, "address", "city")   // JsonExpr<string>, ->
 *     Json.value(users.profile, "age")             // Expr<Option<number>>, ->>
 *     Json.set(users.profile, ["address", "city"], "Paris")
 *     Json.agg(Json.object({ id: users.id, city: Json.get(users.profile, "address", "city") }))
 *
 * - Paths are checked against the schema's type and autocomplete.
 * - Results decode with the sub-schema at that path, so transformations
 *   inside JSON (e.g. `DateTimeUtcFromString`) apply.
 * - A step that may be missing (optional key, array index, record key, a
 *   union member without the key, a JSON `null`) makes the result an
 *   `Option`, as SQL makes it NULL.
 *
 * The functions here are portable: they render to Postgres (`->`, `jsonb_set`,
 * `jsonb_agg`, ...) or SQLite JSON1 (`->`, `json_set`, `json_group_array`, ...).
 * Dialect-only operators live in the dialect packages: `Pg.Json` (containment,
 * key existence, SQL/JSON path, `||`) and `Sqlite.Json` (`json_patch`).
 *
 * How JSON travels: a JSON result is selected as JSON text on every database
 * (Postgres results are cast `::text`), then parsed and decoded with the
 * sub-schema. That keeps decoding identical on every driver, and a JSON
 * string scalar is never confused with JSON text.
 */
import type { JsonScalar, Nullish } from "./internal/wire.ts";
import { jsonText as toJsonText } from "./internal/json.ts";
import type { MutableRow } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import { isBoolean, isNumber, isString } from "effect/Predicate";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as AST from "effect/SchemaAST";
import {
  type AnyCodec,
  type AnyExpr,
  type Expr,
  type ExprTables,
  type ExprType,
  ExprTypeId,
  isExpr,
  type IsNullable,
  type NonNull,
  type Nullable,
  nullable,
  type Node,
  type OrderTerm,
  param,
  type Predicate,
  orBigInt,
  raw,
  SqlBoolean,
  SqlInt,
  variant,
  orderSuffix,
} from "./Expr.ts";
import { type ColumnBuilder, custom } from "./Column.ts";
import { type Column as TableColumn, TableTypeId, type Table } from "./Table.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Match from "effect/Match";

export const JsonTypeId: unique symbol = Symbol.for("effect-orm/Json");
export type JsonTypeId = typeof JsonTypeId;

/** Postgres has `json` and `jsonb`; SQLite stores JSON as text and counts as `json`. */
export type Kind = "json" | "jsonb";

/** Runtime facts about a JSON expression. */
export interface JsonInfo {
  readonly kind: Kind;
  /** Decodes the (non-null) JSON document, from its parsed JSON form. */
  readonly schema: AnyCodec;
  /** The expression may be SQL `NULL`. */
  readonly nullable: boolean;
}

/**
 * The type-level mark of a JSON expression, carried on its `codec`. JSON
 * columns (`Pg.Column.jsonb(schema)`, ...) and every `JsonExpr` have it, which
 * is what lets the functions here accept them and nothing else.
 */
export interface JsonBrand<out K extends Kind, out T> {
  readonly [JsonTypeId]: { readonly kind: K; readonly type: T };
}

/** Anything the functions here accept: a JSON column or a `JsonExpr`. */
export type JsonInput<K extends Kind = Kind> = AnyExpr & { readonly codec: JsonBrand<K, unknown> };

/** A JSON-typed expression, decoding to `T`. */
export interface JsonExpr<
  out T,
  out Tables extends string = never,
  out K extends Kind = Kind,
> extends Expr<T, Tables> {
  readonly codec: JsonBrand<K, Present<T>>;
  readonly json: JsonInfo;
}

/** A JSON aggregate (`jsonb_agg`, ...): never nullable through outer joins. */
export interface JsonAggregate<
  out T,
  out Tables extends string = never,
  out K extends Kind = Kind,
> extends JsonExpr<T, Tables, K> {
  readonly propagatesNull: false;
}

export type KindOf<J> = J extends { readonly codec: JsonBrand<infer K, any> } ? K : never;

/** The codec of a JSON column: decodes to `S["Type"]`, marked as JSON of kind `K`. */
export type JsonCodec<K extends Kind, S extends AnyCodec> = JsonCodecOf<K, S["Type"]>;
export type JsonCodecOf<K extends Kind, T> = Schema.Codec<T, any, never, never> & JsonBrand<K, T>;

/**
 * A JSON column, for dialect packages: `codec` is how the driver stores it,
 * `schema` the document schema the `Json` functions navigate.
 */
export const column = <K extends Kind, S extends AnyCodec>(
  sqlType: string,
  kind: K,
  schema: S,
  codec: AnyCodec,
): ColumnBuilder<JsonCodec<K, S>> =>
  // SAFETY: the column's codec decodes the JSON document of `S`, stored as `K`.
  custom(sqlType, codec as JsonCodec<K, S>, { json: { kind, schema } });

// ---------------------------------------------------------------------------
// Type-level paths
// ---------------------------------------------------------------------------

type Depth = [unknown, unknown, unknown, unknown, unknown, unknown];

/** A JSON value as it is when present: not SQL NULL (`Option.none()`), not JSON `null`. */
type Present<T> = NonNullable<NonNull<T>>;
type Prev<D extends ReadonlyArray<unknown>> = D extends readonly [unknown, ...infer R] ? R : [];

type IsTuple<T extends ReadonlyArray<unknown>> = number extends T["length"] ? false : true;

/** Every path into `T`, as a tuple of keys and indexes (depth-limited). */
export type Path<T, D extends ReadonlyArray<unknown> = Depth> = D extends readonly []
  ? never
  : PathOf<Present<T>, D>;

type PathOf<T, D extends ReadonlyArray<unknown>> =
  T extends ReadonlyArray<infer E>
    ? IsTuple<T> extends true
      ? {
          [I in keyof T & `${number}`]: I extends `${infer N extends number}`
            ? [N] | [N, ...Path<T[I], Prev<D>>]
            : never;
        }[keyof T & `${number}`]
      : [number] | [number, ...Path<E, Prev<D>>]
    : T extends object
      ? { [K in keyof T & string]-?: [K] | [K, ...Path<T[K], Prev<D>>] }[keyof T & string]
      : never;

/** The declared type at `P`, without the `null` that a missing step adds. */
export type Get<T, P> = P extends readonly [infer K, ...infer R]
  ? Get<StepDeclared<NonNull<T>, K>, R>
  : T;

type StepDeclared<T, K> = T extends Nullish
  ? never
  : T extends ReadonlyArray<infer E>
    ? K extends keyof T
      ? T[K]
      : E
    : K extends keyof T
      ? Exclude<T[K], undefined>
      : never;

/**
 * The type of the value at `P`: `Get`, as an `Option` when a step may be
 * missing. Like SQL, a missing key or index yields `NULL`.
 */
export type At<T, P> = AtFrom<NonNull<T>, P, IsNullable<T>>;

type AtFrom<T, P, Missing extends boolean> = P extends readonly [infer K, ...infer R]
  ? AtFrom<StepDeclared<T, K>, R, Missing extends true ? true : MayMiss<T, K>>
  : Missing extends true
    ? Nullable<T>
    : T;

/** `true` when the step `K` into `T` may find nothing. */
type MayMiss<T, K> = true extends (
  T extends Nullish
    ? true
    : T extends ReadonlyArray<unknown>
      ? IsTuple<T> extends true
        ? K extends keyof T
          ? false
          : true
        : true
      : K extends keyof T
        ? string extends keyof T
          ? true
          : {} extends Pick<T, K>
            ? true
            : false
        : true
)
  ? true
  : false;

/** Paths that can be removed: the last step is an optional key, a record key or an array index. */
export type RemovablePath<T, D extends ReadonlyArray<unknown> = Depth> = D extends readonly []
  ? never
  : RemovableOf<Present<T>, D>;

type RemovableOf<T, D extends ReadonlyArray<unknown>> =
  T extends ReadonlyArray<infer E>
    ? IsTuple<T> extends true
      ? never
      : [number] | [number, ...RemovablePath<E, Prev<D>>]
    : T extends object
      ? {
          [K in keyof T & string]-?:
            | (string extends keyof T ? [K] : {} extends Pick<T, K> ? [K] : never)
            | [K, ...RemovablePath<T[K], Prev<D>>];
        }[keyof T & string]
      : never;

/** Paths that lead to an array (not a tuple), for `append` and `arrayLength`. */
export type ArrayPath<T> =
  Path<T> extends infer P
    ? P extends ReadonlyArray<unknown>
      ? Present<Get<Present<T>, P>> extends ReadonlyArray<unknown>
        ? P
        : never
      : never
    : never;

type ElementOf<T> = Present<T> extends ReadonlyArray<infer E> ? E : never;
type ValueOf<T> =
  Present<T> extends infer O ? (O extends ReadonlyArray<infer E> ? E : O[keyof O]) : never;

// ---------------------------------------------------------------------------
// Runtime: schema navigation
// ---------------------------------------------------------------------------

type Key = string | number;

/** Follow suspensions and encodings to the node that describes the stored JSON structure. */
const structural = (ast: AST.AST, depth = 0): AST.AST =>
  depth >= 32
    ? ast
    : AST.isSuspend(ast)
      ? structural(ast.thunk(), depth + 1)
      : ast.encoding && !AST.isObjects(ast) && !AST.isArrays(ast)
        ? structural(Array.lastNonEmpty(ast.encoding).to, depth + 1)
        : ast;

interface Located {
  readonly ast: AST.AST;
  readonly nullable: boolean;
}

class PathError extends Error {}

const stepAst = (ast: AST.AST, key: Key, path: ReadonlyArray<Key>): Located => {
  const structuralResult = structural(ast);
  const fail = () => {
    throw new PathError(`JSON path ${toJsonText(path)}: cannot read ${toJsonText(key)}`);
  };
  return Match.value(structuralResult).pipe(
    Match.tag("Objects", (objects) => {
      if (!isString(key)) return fail();
      const ps = objects.propertySignatures.find(
        (propertySignature) => propertySignature.name === key,
      );
      if (ps) return { ast: ps.type, nullable: AST.isOptional(ps.type) };
      if (Array.isReadonlyArrayNonEmpty(objects.indexSignatures))
        return { ast: objects.indexSignatures[0].type, nullable: true };
      return fail();
    }),
    Match.tag("Arrays", (arrays) => {
      if (!isNumber(key)) return fail();
      if (key < arrays.elements.length)
        return {
          ast: Array.getUnsafe(arrays.elements, key),
          nullable: AST.isOptional(Array.getUnsafe(arrays.elements, key)),
        };
      if (Array.isReadonlyArrayNonEmpty(arrays.rest))
        return { ast: arrays.rest[0], nullable: true };
      return fail();
    }),
    Match.tag("Union", (union) => {
      const found: globalThis.Array<AST.AST> = [];
      let canBeNull = false;
      Array.forEach(union.types, (member) => {
        const match = structural(member);
        if (AST.isNull(match) || AST.isUndefined(match)) {
          canBeNull = true;
          return;
        }
        const step = Result.try(() => stepAst(member, key, path));
        if (Result.isSuccess(step)) {
          found.push(step.success.ast);
          canBeNull ||= step.success.nullable;
        } else if (step.failure instanceof PathError) {
          canBeNull = true;
        } else {
          throw step.failure;
        }
      });
      if (Array.isReadonlyArrayEmpty(found)) return fail();
      return {
        ast: found.length === 1 ? Array.getUnsafe(found, 0) : new AST.Union(found),
        nullable: canBeNull,
      };
    }),
    Match.tag("Unknown", "Any", (item) => {
      return { ast: item, nullable: true };
    }),
    Match.orElse(() => {
      return fail();
    }),
  );
};

const locate = (info: JsonInfo, path: ReadonlyArray<Key>): Located => {
  let ast: AST.AST = info.schema.ast;
  let canBeNull = info.nullable;
  Array.forEach(path, (key) => {
    const located = stepAst(ast, key, path);
    ast = located.ast;
    canBeNull ||= located.nullable;
  });
  return { ast, nullable: canBeNull };
};

const schemaOf = (ast: AST.AST): AnyCodec => Schema.make(ast);

/** The JSON facts of a JSON column or `JsonExpr`. */
export const info = (anyExpr: AnyExpr): JsonInfo => {
  // SAFETY: JSON columns carry their facts in `config.json`, and JSON expressions in `json`;
  // reading an absent one is `undefined`.
  const json = (anyExpr as any).json ?? (anyExpr as any).config?.json;
  if (!json)
    throw new DeclarationError({
      message: "Not a JSON expression: declare the column with a JSON column type",
    });
  return json;
};

// ---------------------------------------------------------------------------
// Runtime: rendering helpers
// ---------------------------------------------------------------------------

const quoteString = (text: string) => `'${text.replace(/'/g, "''")}'`;
const quoteId = (text: string) => `"${text.replace(/"/g, '""')}"`;

/** `"a" -> 'k' -> 0` (each step a literal, so Postgres picks the right `->`). */
const pgSteps = (base: Node, path: ReadonlyArray<Key>, last: "->" | "->>"): Node =>
  raw(
    "(",
    base,
    path
      .map(
        (key, index) =>
          ` ${index === path.length - 1 ? last : "->"} ${isNumber(key) ? String(key) : quoteString(key)}`,
      )
      .join(""),
    ")",
  );

/** A Postgres `text[]` path literal, `'{"a","0"}'`. */
const pgPathArray = (path: ReadonlyArray<Key>): string =>
  `${quoteString(`{${path.map((key) => `"${String(key).replace(/[\\"]/g, (character) => `\\${character}`)}"`).join(",")}}`)}::text[]`;

/**
 * A SQLite JSON path, `'$.a[0]."b c"'`. SQLite's path syntax has no escape for
 * a double quote, so a key with one fails when the statement is compiled for
 * SQLite, leaving the same expression usable on Postgres.
 */
const sqlitePath = (path: ReadonlyArray<Key>, append = false): Node => {
  const unquotable = Array.findFirst(
    path,
    (key): key is string => isString(key) && key.includes('"'),
  );
  if (Option.isSome(unquotable))
    return {
      _tag: "Subquery",
      sources: [],
      render: () => {
        throw new DeclarationError({
          message: `SQLite JSON paths cannot address the key ${toJsonText(unquotable.value)}`,
        });
      },
    };
  const segment = (key: Key) =>
    isNumber(key)
      ? `[${key}]`
      : /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
        ? `.${key}`
        : // A quoted label reads JSON string escapes, so a backslash must be escaped too.
          `.${toJsonText(key)}`;
  const out = `$${path.map(segment).join("")}`;
  return raw(quoteString(append ? `${out}[#]` : out));
};

const fn = (kind: Kind, name: string) => `${kind}_${name}`;

/** On Postgres, `json` values go through `jsonb` for functions that only exist for `jsonb`. */
const asJsonb = (kind: Kind, node: Node): Node => (kind === "jsonb" ? node : raw(node, "::jsonb"));
const fromJsonb = (kind: Kind, node: Node): Node =>
  kind === "jsonb" ? node : raw("(", node, ")::json");

/**
 * A JSON parameter: `$1::jsonb` on Postgres, `json(?)` on SQLite (so it
 * embeds as JSON, not as a string).
 */
const jsonParam = (kind: Kind, value: unknown, codec: AnyCodec): Node => {
  const paramNode = param(value, Schema.fromJsonString(codec));
  return variant({ postgres: raw(paramNode, `::${kind}`), sqlite: raw("json(", paramNode, ")") });
};

/** A JSON input as an argument to a JSON-building function. */
const jsonArg = (anyExpr: AnyExpr): Node =>
  isJson(anyExpr)
    ? variant({ postgres: anyExpr.node, sqlite: raw("json(", anyExpr.node, ")") })
    : anyExpr.node;

const isJson = (anyExpr: AnyExpr): boolean =>
  // SAFETY: JSON columns carry their facts in `config.json`, and JSON expressions in `json`;
  // reading an absent one is `undefined`.
  (anyExpr as any).json !== undefined || (anyExpr as any).config?.json !== undefined;

// SAFETY: the brand is a phantom type: nothing reads it at run time.
const phantom = {} as Expr<any, any>[ExprTypeId];

/** Decode JSON text with `schema` (SQL NULL as `Option.none()`, when nullable). */
const jsonText = (schema: AnyCodec, isNullable: boolean): AnyCodec =>
  isNullable ? nullable(Schema.fromJsonString(schema)) : Schema.fromJsonString(schema);

/** A JSON value to bind: `Option.none()` binds NULL, `Option.some(v)` binds `v`. */
const bindJson = (kind: Kind, value: unknown, codec: AnyCodec): Node =>
  Option.isOption(value)
    ? Option.match(value, {
        onNone: () => raw("NULL"),
        onSome: (innerValue) => jsonParam(kind, innerValue, codec),
      })
    : jsonParam(kind, value, codec);

/** Build a `JsonExpr` from its node and the schema of the document it yields. */
export const make = <T, Tables extends string = never, K extends Kind = Kind>(
  node: Node,
  kind: K,
  schema: AnyCodec,
  canBeNull: boolean,
  propagatesNull = true,
): JsonExpr<T, Tables, K> => {
  const json: JsonInfo = { kind, schema, nullable: canBeNull };
  return {
    [ExprTypeId]: phantom,
    node,
    schema: jsonText(schema, canBeNull),
    propagatesNull,
    selectNode: variant({ postgres: raw("(", node, ")::text"), sqlite: node }),
    bind: (value) => bindJson(kind, value, schema),
    // SAFETY: `codec` is the document's schema, read by `Expr`'s untyped column plumbing.
    codec: schema as any,
    json,
  };
};

/** The schema of a value inside JSON built from `anyExpr`. */
const elementSchema = (anyExpr: AnyExpr): AnyCodec => {
  if (isJson(anyExpr)) {
    const jsonInfo = info(anyExpr);
    return jsonInfo.nullable ? nullable(jsonInfo.schema) : jsonInfo.schema;
  }
  return anyExpr.schema;
};

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * The JSON value at a path (`->`): a `JsonExpr` that decodes with the
 * sub-schema and can be read further, compared or aggregated.
 *
 *     Json.get(users.profile, "address", "city")   // JsonExpr<string, "users">
 *     Json.get(users.profile, "tags", 0)           // JsonExpr<Option<string>, "users">
 */
export const get = <J extends JsonInput, const P extends Path<ExprType<J>>>(
  json: J,
  ...path: P
): JsonExpr<At<ExprType<J>, P>, ExprTables<J>, KindOf<J>> => {
  const jsonInfo = info(json);
  const at = locate(jsonInfo, path);
  const node = variant({
    postgres: pgSteps(json.node, path, "->"),
    sqlite: raw("(", json.node, ` -> `, sqlitePath(path), `)`),
  });
  // SAFETY: an expression's storage kind is the kind its JSON facts record.
  return make(node, jsonInfo.kind as KindOf<J>, schemaOf(at.ast), at.nullable);
};

type Scalar = "string" | "number" | "boolean";

/** The scalar kind a schema stores in JSON, or `none` when it is not one scalar. */
const scalarOf = (ast: AST.AST): Option.Option<Scalar> => {
  const encoded = AST.toEncoded(ast);
  const kinds = MutableHashSet.empty<Scalar>();
  const visit = (innerAst: AST.AST): boolean => {
    return Match.value(innerAst).pipe(
      Match.tag("String", "TemplateLiteral", () => {
        MutableHashSet.add(kinds, "string");
        return true;
      }),
      Match.tag("Number", () => {
        MutableHashSet.add(kinds, "number");
        return true;
      }),
      Match.tag("Boolean", () => {
        MutableHashSet.add(kinds, "boolean");
        return true;
      }),
      Match.tag("Literal", (item) => {
        if (isString(item.literal)) MutableHashSet.add(kinds, "string");
        else if (isNumber(item.literal)) MutableHashSet.add(kinds, "number");
        else if (isBoolean(item.literal)) MutableHashSet.add(kinds, "boolean");
        else return false;
        return true;
      }),
      Match.tag("Enum", (item) => {
        Array.forEach(item.enums, ([, innerValue]) => {
          MutableHashSet.add(kinds, isNumber(innerValue) ? "number" : "string");
        });
        return true;
      }),
      Match.tag("Null", () => {
        return true;
      }),
      Match.tag("Union", (union) => {
        return union.types.every(visit);
      }),
      Match.tag("Suspend", (suspend) => {
        return visit(suspend.thunk());
      }),
      Match.orElse(() => {
        return false;
      }),
    );
  };
  return visit(encoded) && MutableHashSet.size(kinds) === 1
    ? Array.head([...kinds])
    : Option.none();
};

/** Scalar types `value` can extract. */
type ScalarValue = JsonScalar;
type ScalarPath<T> =
  Path<T> extends infer P
    ? P extends ReadonlyArray<unknown>
      ? Get<Present<T>, P> extends ScalarValue
        ? P
        : never
      : never
    : never;

/**
 * The scalar at a path as a SQL value (`->>`, cast on Postgres to the
 * schema's type), for comparisons, ordering and arithmetic in SQL:
 *
 *     db.select().from(users).where(gt(Json.value(users.profile, "age"), 30))
 *
 * Only paths to a string, number or boolean are accepted. Values that the
 * schema transforms from a scalar (e.g. a `DateTimeUtcFromString`) are
 * accepted at runtime and compare as their stored form.
 */
export const value = <J extends JsonInput, const P extends ScalarPath<ExprType<J>>>(
  json: J,
  ...path: P
): Expr<At<ExprType<J>, P>, ExprTables<J>> => {
  const jsonInfo = info(json);
  const at = locate(jsonInfo, path);
  const scalar = Option.getOrElse(scalarOf(at.ast), () => {
    throw new DeclarationError({
      message: `Json.value: ${toJsonText(path)} is not a string, number or boolean; use Json.get`,
    });
  });
  const text = pgSteps(json.node, path, "->>");
  const pg =
    scalar === "number"
      ? raw("(", text, "::double precision)")
      : scalar === "boolean"
        ? raw("(", text, "::boolean)")
        : text;
  const node = variant({
    postgres: pg,
    sqlite: raw("(", json.node, ` ->> `, sqlitePath(path), `)`),
  });
  const sub = schemaOf(at.ast);
  // SQLite returns JSON booleans as 0 / 1, and JSON integers as a `bigint`
  // under `SqlClient.SafeIntegers`.
  const decode = scalar === "boolean" ? SqlBoolean : scalar === "number" ? orBigInt(sub) : sub;
  return {
    [ExprTypeId]: phantom,
    node,
    schema: at.nullable ? nullable(decode) : decode,
    propagatesNull: true,
    bind: (innerValue) =>
      variant({
        postgres: param(innerValue, sub),
        sqlite: param(innerValue, scalar === "boolean" ? Schema.BooleanFromBit : sub),
      }),
  };
};

export type TypeName = "object" | "array" | "string" | "number" | "boolean" | "null";

/**
 * The JSON type at a path (`jsonb_typeof` / `json_type`), normalised to
 * `"object" | "array" | "string" | "number" | "boolean" | "null"`;
 * SQL `NULL` when the path is missing.
 */
export const typeOf = <J extends JsonInput, const P extends Path<ExprType<J>> | []>(
  json: J,
  ...path: P
): Expr<Nullable<TypeName>, ExprTables<J>> => {
  const jsonInfo = info(json);
  locate(jsonInfo, path);
  const pgTarget = path.length ? pgSteps(json.node, path, "->") : json.node;
  const node = variant({
    postgres: raw(`${fn(jsonInfo.kind, "typeof")}(`, pgTarget, ")"),
    sqlite: raw(
      "(CASE json_type(",
      json.node,
      `, `,
      sqlitePath(path),
      `) WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' WHEN 'text' THEN 'string' WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' ELSE json_type(`,
      json.node,
      `, `,
      sqlitePath(path),
      `) END)`,
    ),
  });
  return {
    [ExprTypeId]: phantom,
    node,
    schema: nullable(Schema.Literals(["object", "array", "string", "number", "boolean", "null"])),
    propagatesNull: true,
  };
};

/** The length of the array at a path (`jsonb_array_length` / `json_array_length`). */
export const arrayLength = <J extends JsonInput, const P extends ArrayPath<ExprType<J>> | []>(
  json: J,
  ...path: P
): Expr<Nullable<number>, ExprTables<J>> => {
  const jsonInfo = info(json);
  locate(jsonInfo, path);
  const pgTarget = path.length ? pgSteps(json.node, path, "->") : json.node;
  return {
    [ExprTypeId]: phantom,
    node: variant({
      postgres: raw(`${fn(jsonInfo.kind, "array_length")}(`, pgTarget, ")"),
      sqlite: raw("json_array_length(", json.node, `, `, sqlitePath(path), `)`),
    }),
    schema: nullable(SqlInt),
    propagatesNull: true,
  };
};

// ---------------------------------------------------------------------------
// Updating (use in `update(...).set({ col: Json.set(col, ...) })`)
// ---------------------------------------------------------------------------

/**
 * Replace the value at a path (`jsonb_set` / `json_set`). The value is typed
 * and encoded with the sub-schema at the path.
 *
 *     db.update(users).set({ profile: Json.set(users.profile, ["address", "city"], "Paris") })
 *
 * Like the SQL functions, a missing parent leaves the document unchanged
 * (Postgres) or is created (SQLite creates only the last key too).
 */
export const set = <J extends JsonInput, const P extends Path<ExprType<J>>>(
  json: J,
  path: P,
  val: Get<Present<ExprType<J>>, P>,
): JsonExpr<ExprType<J>, ExprTables<J>, KindOf<J>> => {
  const jsonInfo = info(json);
  const at = locate(jsonInfo, path);
  const jsonParamResult = jsonParam("jsonb", val, schemaOf(at.ast));
  const node = variant({
    postgres: fromJsonb(
      jsonInfo.kind,
      raw(
        "jsonb_set(",
        asJsonb(jsonInfo.kind, json.node),
        `, ${pgPathArray(path)}, `,
        jsonParamResult,
        ", true)",
      ),
    ),
    sqlite: raw("json_set(", json.node, `, `, sqlitePath(path), `, `, jsonParamResult, ")"),
  });
  // SAFETY: an expression's storage kind is the kind its JSON facts record.
  return make(node, jsonInfo.kind as KindOf<J>, jsonInfo.schema, jsonInfo.nullable);
};

/** Append to the array at a path (`jsonb_insert(..., true)` / `json_insert(..., '$[#]')`). */
export const append = <J extends JsonInput, const P extends ArrayPath<ExprType<J>> | []>(
  json: J,
  path: P,
  element: ElementOf<Get<Present<ExprType<J>>, P>>,
): JsonExpr<ExprType<J>, ExprTables<J>, KindOf<J>> => {
  const jsonInfo = info(json);
  const at = locate(jsonInfo, [...path, 0]);
  const jsonParamResult = jsonParam("jsonb", element, schemaOf(at.ast));
  const target = path.length ? pgSteps(json.node, path, "->") : json.node;
  const node = variant({
    postgres: fromJsonb(
      jsonInfo.kind,
      // jsonb_insert with an index of -1 and insert_after appends, but not to an empty array.
      path.length
        ? raw(
            "jsonb_set(",
            asJsonb(jsonInfo.kind, json.node),
            `, ${pgPathArray(path)}, coalesce(`,
            asJsonb(jsonInfo.kind, target),
            ", '[]'::jsonb) || jsonb_build_array(",
            jsonParamResult,
            "), false)",
          )
        : raw(
            "(",
            asJsonb(jsonInfo.kind, json.node),
            " || jsonb_build_array(",
            jsonParamResult,
            "))",
          ),
    ),
    sqlite: raw(
      "json_insert(",
      json.node,
      `, `,
      sqlitePath(path, true),
      `, `,
      jsonParamResult,
      ")",
    ),
  });
  // SAFETY: an expression's storage kind is the kind its JSON facts record.
  return make(node, jsonInfo.kind as KindOf<J>, jsonInfo.schema, jsonInfo.nullable);
};

/**
 * Remove the value at a path (`#-` / `json_remove`). Only optional keys,
 * record keys and array elements can be removed, so the result still
 * matches the schema.
 */
export const remove = <J extends JsonInput, const P extends RemovablePath<ExprType<J>>>(
  json: J,
  ...path: P
): JsonExpr<ExprType<J>, ExprTables<J>, KindOf<J>> => {
  const jsonInfo = info(json);
  locate(jsonInfo, path);
  const node = variant({
    postgres: fromJsonb(
      jsonInfo.kind,
      raw("(", asJsonb(jsonInfo.kind, json.node), ` #- ${pgPathArray(path)})`),
    ),
    sqlite: raw("json_remove(", json.node, `, `, sqlitePath(path), `)`),
  });
  // SAFETY: an expression's storage kind is the kind its JSON facts record.
  return make(node, jsonInfo.kind as KindOf<J>, jsonInfo.schema, jsonInfo.nullable);
};

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

type FieldsType<F extends globalThis.Record<string, AnyExpr>> = {
  readonly [K in keyof F]: ExprType<F[K]>;
};

/**
 * Build a JSON object from expressions (`jsonb_build_object` / `json_object`),
 * typed and decoded field by field. JSON inputs nest as JSON.
 *
 *     Json.object({ id: users.id, name: users.name, city: Json.get(users.profile, "address", "city") })
 *
 * Scalar fields decode with their column's schema applied to the JSON value,
 * which matches the driver's form for numbers, text, booleans and
 * timestamps (which also decode from the ISO text Postgres puts in JSON).
 * Columns JSON cannot hold (a SQLite blob) need an explicit conversion.
 */
export const object = <const F extends globalThis.Record<string, AnyExpr>>(
  fields: F,
): JsonExpr<FieldsType<F>, ExprTables<F[keyof F]>, "jsonb"> => {
  const parts: globalThis.Array<string | Node> = [];
  const schemas: globalThis.Record<string, AnyCodec> = {};
  Record.toEntries(fields).forEach(([key, anyExpr], idx) => {
    if (idx > 0) parts.push(", ");
    parts.push(`${quoteString(key)}, `, jsonArg(anyExpr));
    schemas[key] = elementSchema(anyExpr);
  });
  const args = raw(...parts);
  const node = variant({
    postgres: raw("jsonb_build_object(", args, ")"),
    sqlite: raw("json_object(", args, ")"),
  });
  // SAFETY: a struct schema is a codec.
  return make(node, "jsonb", Schema.Struct(schemas) as AnyCodec, false);
};

/** Build a JSON array (tuple) from expressions (`jsonb_build_array` / `json_array`). */
export const array = <const E extends ReadonlyArray<AnyExpr>>(
  ...elements: E
): JsonExpr<{ readonly [I in keyof E]: ExprType<E[I]> }, ExprTables<E[number]>, "jsonb"> => {
  const parts: globalThis.Array<string | Node> = [];
  elements.forEach((element, idx) => {
    if (idx > 0) parts.push(", ");
    parts.push(jsonArg(element));
  });
  const args = raw(...parts);
  const node = variant({
    postgres: raw("jsonb_build_array(", args, ")"),
    sqlite: raw("json_array(", args, ")"),
  });
  // SAFETY: a tuple schema is a codec.
  return make(node, "jsonb", Schema.Tuple(elements.map(elementSchema)) as AnyCodec, false);
};

/** A typed JSON literal, encoded with `schema`. */
export const literal = <S extends AnyCodec>(
  schema: S,
  val: S["Type"],
): JsonExpr<S["Type"], never, "jsonb"> =>
  make(jsonParam("jsonb", val, schema), "jsonb", schema, false);

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

export interface AggOptions<Tables extends string> {
  readonly orderBy?: OrderTerm<Tables> | ReadonlyArray<OrderTerm<Tables>>;
  /** Aggregate only rows matching the predicate (`FILTER (WHERE ...)`), e.g. skip outer-join gaps. */
  readonly filter?: Predicate<Tables>;
}

interface AggTail {
  readonly order: Node;
  readonly filter: Node;
}

const aggTail = (options?: AggOptions<string>): AggTail => {
  // SAFETY: `orderBy` is one term or an array of them, and the array was handled first.
  const terms = options?.orderBy
    ? globalThis.Array.isArray(options.orderBy)
      ? options.orderBy
      : [options.orderBy as OrderTerm<string>]
    : [];
  const order: globalThis.Array<string | Node> = [];
  terms.forEach((term, index) =>
    order.push(index === 0 ? " ORDER BY " : ", ", term.expr.node, orderSuffix(term)),
  );
  return {
    order: raw(...order),
    filter: options?.filter ? raw(" FILTER (WHERE ", options.filter.node, ")") : raw(),
  };
};

/**
 * Aggregate rows into a JSON array (`jsonb_agg` / `json_group_array`); an
 * empty group gives `[]`, not `NULL`.
 *
 *     db.select({ author: users.name, posts: Json.agg(Json.object({ id: posts.id, title: posts.title })) })
 *       .from(users).innerJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id)
 */
export const agg = <E extends AnyExpr, Tables extends string = never>(
  expr: E,
  options?: AggOptions<Tables>,
): JsonAggregate<ReadonlyArray<ExprType<E>>, ExprTables<E> | NoInfer<Tables>, "jsonb"> => {
  const { order, filter } = aggTail(options);
  const node = variant({
    postgres: raw("coalesce(jsonb_agg(", expr.node, order, ")", filter, ", '[]'::jsonb)"),
    sqlite: raw("json_group_array(", jsonArg(expr), order, ")", filter),
  });
  // SAFETY: an array schema is a codec; the aggregate's declared type is the array of its element's
  // type.
  return make(node, "jsonb", Schema.Array(elementSchema(expr)) as AnyCodec, false, false) as any;
};

/** Aggregate key / value pairs into a JSON object (`jsonb_object_agg` / `json_group_object`). */
export const objectAgg = <
  K extends Expr<string, string>,
  V extends AnyExpr,
  Tables extends string = never,
>(
  key: K,
  val: V,
  options?: AggOptions<Tables>,
): JsonAggregate<
  { readonly [k: string]: ExprType<V> },
  ExprTables<K> | ExprTables<V> | NoInfer<Tables>,
  "jsonb"
> => {
  const { order, filter } = aggTail(options);
  const node = variant({
    postgres: raw(
      "coalesce(jsonb_object_agg(",
      key.node,
      ", ",
      val.node,
      order,
      ")",
      filter,
      ", '{}'::jsonb)",
    ),
    sqlite: raw("json_group_object(", key.node, ", ", jsonArg(val), order, ")", filter),
  });
  // SAFETY: a record schema is a codec; the aggregate's declared type is the record of its value's
  // type.
  return make(
    node,
    "jsonb",
    // SAFETY: a record schema is a codec.
    Schema.Record(Schema.String, elementSchema(val)) as AnyCodec,
    false,
    false,
  ) as any;
};

// ---------------------------------------------------------------------------
// Table-valued functions (FROM / JOIN)
// ---------------------------------------------------------------------------

export const SourceDepsTypeId: unique symbol = Symbol.for("effect-orm/Json/SourceDeps");
export type SourceDepsTypeId = typeof SourceDepsTypeId;

/**
 * A table-valued function: joinable like a table under its alias, but it
 * reads other tables of the query (`Deps`), which must already be joined.
 */
export type Source<A extends string, Cols, Deps extends string> = Table<A, Cols, never> & {
  readonly [SourceDepsTypeId]: (_: never) => Deps;
};

const sourceTable = (
  alias: string,
  columns: globalThis.Record<string, AnyExpr>,
  source: Node,
): any => {
  const cols: MutableRow = {};
  Array.forEach(Record.toEntries(columns), ([key, anyExpr]) => {
    cols[key] = {
      ...anyExpr,
      _tag: "Column",
      key,
      name: key,
      table: alias,
      // SAFETY: a JSON expression carries its facts in `json`; reading an absent one is
      // `undefined`.
      codec: (anyExpr as any).json?.schema ?? anyExpr.schema,
      // SAFETY: a JSON expression carries its facts in `json`; reading an absent one is
      // `undefined`.
      config: { notNull: true, json: (anyExpr as any).json },
    };
  });
  return {
    ...cols,
    [TableTypeId]: { name: alias, sqlName: "", columns: cols, source },
    [SourceDepsTypeId]: undefined,
  };
};

const columnOf = (table: string, name: string): Node => ({ _tag: "Column", table, name });

/** The value of a `json_each` row on SQLite, as JSON text (`base -> fullkey`). */
const sqliteEachValue = (base: Node, alias: string): Node =>
  raw("(", base, " -> ", columnOf(alias, "fullkey"), ")");

/**
 * The elements of a JSON array, as a source to join (`jsonb_array_elements`
 * / `json_each`). `value` is a `JsonExpr` of the element type, `index` its
 * 0-based position.
 *
 *     const tag = Json.elements(posts.tags, "tag")
 *     db.select({ id: posts.id, tag: Json.value(tag.value) }).from(posts).crossJoin(tag)
 */
export const elements = <
  J extends JsonInput & { readonly codec: JsonBrand<Kind, ReadonlyArray<unknown>> },
  const A extends string,
>(
  json: J,
  alias: A,
): Source<
  A,
  {
    readonly value: TableColumn<A, JsonCodecOf<KindOf<J>, ElementOf<ExprType<J>>>, true, false>;
    readonly index: TableColumn<A, Schema.Codec<number>, true, false>;
  },
  ExprTables<J>
> => {
  const jsonInfo = info(json);
  const el = locate({ ...jsonInfo, nullable: false }, [0]);
  const sub = schemaOf(el.ast);
  const elNullable = structural(el.ast)._tag === "Null";
  const val = make(
    variant({ postgres: columnOf(alias, "value"), sqlite: sqliteEachValue(json.node, alias) }),
    jsonInfo.kind,
    sub,
    elNullable,
  );
  const index: AnyExpr = {
    [ExprTypeId]: phantom,
    node: variant({
      postgres: raw("(", columnOf(alias, "ordinality"), " - 1)::integer"),
      sqlite: columnOf(alias, "key"),
    }),
    schema: SqlInt,
    propagatesNull: true,
  };
  const source = variant({
    postgres: raw(
      `${fn(jsonInfo.kind, "array_elements")}(`,
      json.node,
      `) WITH ORDINALITY AS ${quoteId(alias)}("value", "ordinality")`,
    ),
    sqlite: raw("json_each(", json.node, `) AS ${quoteId(alias)}`),
  });
  return sourceTable(alias, { value: val, index }, source);
};

/**
 * The key / value pairs of a JSON object, as a source to join (`jsonb_each`
 * / `json_each`). For a record type `value` has the record's value type; for
 * a struct, the union of its property types.
 */
export const entries = <J extends JsonInput, const A extends string>(
  json: J,
  alias: A,
): Source<
  A,
  {
    readonly key: TableColumn<A, Schema.Codec<string>, true, false>;
    readonly value: TableColumn<A, JsonCodecOf<KindOf<J>, ValueOf<ExprType<J>>>, true, false>;
  },
  ExprTables<J>
> => {
  const jsonInfo = info(json);
  const ast = structural(jsonInfo.schema.ast);
  let valueAst: AST.AST;
  if (AST.isObjects(ast)) {
    const types = [
      ...ast.propertySignatures.map((propertySignature) => propertySignature.type),
      ...ast.indexSignatures.map((indexSignature) => indexSignature.type),
    ];
    valueAst = types.length === 1 ? Array.getUnsafe(types, 0) : new AST.Union(types);
  } else valueAst = AST.unknown;
  const val = make(
    variant({ postgres: columnOf(alias, "value"), sqlite: sqliteEachValue(json.node, alias) }),
    jsonInfo.kind,
    schemaOf(valueAst),
    false,
  );
  const key: AnyExpr = {
    [ExprTypeId]: phantom,
    node: columnOf(alias, "key"),
    schema: Schema.String,
    propagatesNull: true,
  };
  const source = variant({
    postgres: raw(
      `${fn(jsonInfo.kind, "each")}(`,
      json.node,
      `) AS ${quoteId(alias)}("key", "value")`,
    ),
    sqlite: raw("json_each(", json.node, `) AS ${quoteId(alias)}`),
  });
  return sourceTable(alias, { key, value: val }, source);
};

/** @internal */
export const isJsonExpr = (input: unknown): input is JsonExpr<unknown, string> =>
  // SAFETY: a JSON expression carries its facts in `json`; reading an absent one is `undefined`.
  isExpr(input) && (input as any).json !== undefined;
