/**
 * Postgres functions, including trigger functions.
 *
 * A function is declared in two layers: the language-neutral declaration
 * (`CREATE FUNCTION`: name, typed arguments and return type, volatility,
 * security...) and a body in some language. Bodies are pluggable:
 * `Function.sql(...)` for a SQL function, `Plpgsql.block(...)` for
 * PL/pgSQL, or anything else implementing `Body`.
 *
 *     const slugify = Function.make("slugify", {
 *       args: { input: Column.text() },
 *       returns: Column.text(),
 *       volatility: "immutable",
 *       strict: true,
 *     }, ({ input }) => Function.sql(sql`lower(regexp_replace(${input}, '[^a-z0-9]+', '-', 'g'))`.as(Schema.String)))
 *
 *     db.select({ slug: slugify({ input: posts.title }) }).from(posts)   // Expr<string, "posts">
 *
 * The body callback gets the arguments as typed expressions, and the type a
 * body returns is checked against `returns`. Trigger functions get the
 * trigger's table as typed `NEW` / `OLD` rows (see `trigger`).
 *
 * The string forms still work:
 *
 *     const touch = Function.trigger("touch_updated_at", `
 *       BEGIN
 *         NEW.updated_at := now();
 *         RETURN NEW;
 *       END`)
 *
 * A changed body (same arguments and return type) is applied in place with
 * `CREATE OR REPLACE`, so triggers using the function stay. A changed
 * signature drops and recreates the function and everything that uses it.
 */
import * as Option from "effect/Option";
import type { MutableFields, UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Array from "effect/Array";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Expr, Query, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import type { AnyCodec, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { nullable, encoderFor } from "@thomasfosterau/effect-orm/Expr";
import { defined, definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

// ---------------------------------------------------------------------------
// Definitions (what the migrator stores and renders)
// ---------------------------------------------------------------------------

export type Volatility = "volatile" | "stable" | "immutable" | "VOLATILE" | "STABLE" | "IMMUTABLE";

export interface FunctionOptions {
  /** The argument list, e.g. `"a integer, b integer"`. */
  readonly args?: string;
  readonly returns: string;
  readonly language?: "plpgsql" | "sql" | (string & {});
  readonly body: string;
  readonly volatility?: Volatility;
  /** Objects the function uses (types, tables...), so it is created after them. */
  readonly dependsOn?: ReadonlyArray<object>;
  /** The Postgres schema the function lives in, if not the default one. */
  readonly namespace?: string;
}

/**
 * The function as the migrator sees it. Options left at Postgres's defaults
 * are left out, so declarations that do not use them snapshot as before.
 */
export interface FunctionDefinition {
  readonly args: string;
  readonly returns: string;
  readonly language: string;
  readonly body: string;
  readonly volatility: string;
  /** The argument list without defaults, when `args` has some (for `DROP FUNCTION`). */
  readonly signature?: string;
  readonly strict?: true;
  readonly security?: "DEFINER";
  readonly parallel?: "SAFE" | "RESTRICTED";
  readonly leakproof?: true;
  readonly cost?: number;
  /** `SET name = value` configuration, e.g. `{ search_path: "pg_catalog, public" }`. */
  readonly set?: Readonly<globalThis.Record<string, string>>;
  /** Set-returning: `ROWS n`, the planner's estimate of how many rows it returns. */
  readonly rows?: number;
}

export interface PgFunction extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly namespace?: string;
}

const makeUntyped = (name: string, options: FunctionOptions): PgFunction =>
  SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "function",
      name,
      namespace: options.namespace,
      snapshot: (ctx) => ({
        dependsOn: (options.dependsOn ?? []).map(ctx.keyOf),
        definition: {
          args: options.args ?? "",
          returns: options.returns,
          language: options.language ?? "plpgsql",
          body: options.body.trim(),
          volatility: (options.volatility ?? "VOLATILE").toUpperCase(),
        } satisfies FunctionDefinition,
      }),
    }),
    { name, ...definedKeys({ namespace: options.namespace }) },
  );

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

export const BodyTypeId: unique symbol = Symbol.for("effect-orm-pg/Function/Body");
export type BodyTypeId = typeof BodyTypeId;

/**
 * A function body in some language. `R` is the type it returns, checked
 * against the declaration's `returns`.
 */
export interface Body<out R> {
  readonly [BodyTypeId]: { readonly R: (_: never) => R };
  /** The `LANGUAGE` of the function. */
  readonly language: string;
  /** The body's source text, for `AS $fn$ ... $fn$`. */
  readonly render: (dialect: Dialect.Dialect) => string;
  /** Qualified names of the tables and views the body reads and writes. */
  readonly sources: () => ReadonlyArray<string>;
}

export const makeBody = <R>(options: {
  readonly language: string;
  readonly render: (dialect: Dialect.Dialect) => string;
  readonly sources?: () => ReadonlyArray<string>;
}): Body<R> => ({
  // SAFETY: the body's return type is a phantom: nothing reads it at run time.
  [BodyTypeId]: { R: undefined as never },
  language: options.language,
  render: options.render,
  sources: options.sources ?? (() => []),
});

export const isBody = (input: unknown): input is Body<unknown> =>
  Predicate.isObjectOrArray(input) && BodyTypeId in input;

const renderExpr = (dialect: Dialect.Dialect, node: Expr.Node): string =>
  new Dialect.Compiler(dialect, true).node(node);

/**
 * A SQL-language body: one expression (`SELECT <expr>`), or a query built
 * with `Query.unbound`. Arguments are referred to as `function.argument`,
 * so they never clash with column names.
 */
export function sql<T>(value: Expr.Expr<T>): Body<T>;
export function sql(value: Query.Embeddable): Body<any>;
export function sql(value: Expr.AnyExpr | Query.Embeddable): Body<unknown> {
  if (Query.isEmbeddable(value)) {
    const embedded = value[Query.EmbedId]();
    return makeBody({ language: "sql", render: embedded.sql, sources: () => embedded.sources });
  }
  return makeBody({
    language: "sql",
    render: (dialect) => `SELECT ${renderExpr(dialect, value.node)}`,
    sources: () => [...Expr.subquerySources(value.node)],
  });
}

// ---------------------------------------------------------------------------
// Typed declarations
// ---------------------------------------------------------------------------

export type AnyBuilder = ColumnBuilder<AnyCodec, boolean, boolean, boolean, boolean>;

/** Arguments, by name, typed by column builders: `{ input: Column.text() }`. */
export type Args = { readonly [name: string]: AnyBuilder };

/** What a column builder decodes to: an `Option` when it is nullable. */
export type TypeOf<B> =
  B extends ColumnBuilder<infer S, infer NN, any, any, any>
    ? NN extends true
      ? S["Type"]
      : Option.Option<S["Type"]>
    : never;

type HasDefault<B> = B extends ColumnBuilder<any, any, infer D, any, any> ? D : false;

/** The arguments inside the body: typed expressions. */
export type ArgExprs<A extends Args> = { readonly [K in keyof A]: Expr.Expr<TypeOf<A[K]>> };

/** A value or expression for an argument of type `T`: a nullable one takes either, with or without its `Option`. */
type Operand<T> = Table.WriteValue<T> | Expr.Expr<Table.WriteValue<T>, string>;

/** What a call takes: a value or an expression per argument; arguments with a default are optional. */
export type CallArgs<A extends Args> = {
  readonly [K in keyof A as HasDefault<A[K]> extends true ? never : K]: Operand<TypeOf<A[K]>>;
} & {
  readonly [K in keyof A as HasDefault<A[K]> extends true ? K : never]?: Operand<TypeOf<A[K]>>;
};

type CallTables<C> = {
  [K in keyof C]: C[K] extends Expr.Expr<any, infer L> ? L : never;
}[keyof C];

type Returns<Ret> = [Ret] extends [never] ? void : Ret extends AnyBuilder ? TypeOf<Ret> : void;

/**
 * A typed function: a schema object, and callable in queries with named
 * arguments (`f(name => value)`), so their order cannot go wrong.
 */
export type TypedFunction<A extends Args, R> = PgFunction & {
  readonly args: A;
} & ({} extends CallArgs<A>
    ? {
        (): Expr.Expr<R, PostgresOnly>;
        <const C extends CallArgs<A>>(args: C): Expr.Expr<R, CallTables<C> | PostgresOnly>;
      }
    : { <const C extends CallArgs<A>>(args: C): Expr.Expr<R, CallTables<C> | PostgresOnly> });

/** The language-neutral part of `CREATE FUNCTION`. */
export interface Declaration<A extends Args, Ret extends AnyBuilder = never> {
  readonly args?: A;
  /** The return type. Left out, the function returns `void`. */
  readonly returns?: Ret;
  readonly volatility?: Volatility;
  /** `STRICT`: the function is not called (and returns NULL) when an argument is NULL. */
  readonly strict?: boolean;
  /** `SECURITY DEFINER` runs with the owner's privileges: set `set.search_path` with it. */
  readonly security?: "invoker" | "definer";
  readonly parallel?: "unsafe" | "restricted" | "safe";
  readonly leakproof?: boolean;
  readonly cost?: number;
  /** Configuration set while the function runs, e.g. `{ search_path: "pg_catalog, public" }`. */
  readonly set?: Readonly<globalThis.Record<string, string>>;
  /** Objects the function uses beyond the tables its body reads and writes. */
  readonly dependsOn?: ReadonlyArray<object>;
  /** The Postgres schema the function lives in, if not the default one. */
  readonly namespace?: string;
}

const argRef = (fn: string, arg: string): Expr.Node =>
  Expr.raw(Expr.identifier(fn), ".", Expr.identifier(arg));

const codecOf = (anyBuilder: AnyBuilder): AnyCodec =>
  anyBuilder.config.notNull ? anyBuilder.schema : nullable(anyBuilder.schema);

const defaultOf = (dialect: Dialect.Dialect, anyBuilder: AnyBuilder): Option.Option<string> => {
  if (anyBuilder.config.defaultValue)
    return Option.some(
      dialect.literal(
        Schema.encodeUnknownSync(
          encoderFor(codecOf(anyBuilder), anyBuilder.config.defaultValue.value),
        )(anyBuilder.config.defaultValue.value),
      ),
    );
  return Option.fromUndefinedOr(anyBuilder.config.defaultSql);
};

const renderArgs = (dialect: Dialect.Dialect, args: Args, defaults = true): string =>
  Record.toEntries(args)
    .map(([name, anyBuilder]) => {
      const defaultOfResult = defaults ? defaultOf(dialect, anyBuilder) : Option.none();
      return `${dialect.quote(name)} ${anyBuilder.config.sqlType}${Option.match(defaultOfResult, { onNone: () => "", onSome: (value) => ` DEFAULT ${value}` })}`;
    })
    .join(", ");

const optionsDefinition = (
  data: Omit<Declaration<Args, AnyBuilder>, "args" | "returns">,
): Partial<FunctionDefinition> => ({
  ...definedKeys({
    strict: data.strict ? (true as const) : undefined,
    security: data.security === "definer" ? ("DEFINER" as const) : undefined,
  }),
  ...definedKeys({
    parallel:
      // SAFETY: `parallel` is one of "safe", "restricted" or "unsafe", and "unsafe" is left out
      // here.
      data.parallel && data.parallel !== "unsafe"
        ? (data.parallel.toUpperCase() as "SAFE" | "RESTRICTED")
        : undefined,
  }),
  ...definedKeys({
    leakproof: data.leakproof ? (true as const) : undefined,
    cost: data.cost,
    set: data.set && Record.keys(data.set).length ? data.set : undefined,
  }),
});

/** Build a schema object for a function whose body has been built. */
const declare = (
  name: string,
  declaration: Declaration<Args, AnyBuilder>,
  returnsSql: string,
  body: Body<unknown>,
  extraDependsOn: ReadonlyArray<object> = [],
): SchemaObject.Definition =>
  defined<SchemaObject.Definition>({
    kind: "function",
    name,
    namespace: declaration.namespace,
    snapshot: (ctx) => {
      const builders = [
        ...Record.values(declaration.args ?? {}),
        ...(declaration.returns ? [declaration.returns] : []),
      ];
      const objects = [
        ...(declaration.dependsOn ?? []),
        ...extraDependsOn,
        ...builders.flatMap((builder) => builder.config.dependsOn),
      ];
      const keys = [...objects.map(ctx.keyOf), ...body.sources().map(ctx.relationKey)];
      const args = renderArgs(ctx.dialect, declaration.args ?? {});
      const signature = renderArgs(ctx.dialect, declaration.args ?? {}, false);
      return {
        dependsOn: Array.dedupe(keys),
        definition: {
          args,
          ...definedKeys({ signature: signature !== args ? signature : undefined }),
          returns: returnsSql,
          language: body.language,
          body: body.render(ctx.dialect).trim(),
          volatility: (declaration.volatility ?? "volatile").toUpperCase(),
          ...optionsDefinition(declaration),
        } satisfies FunctionDefinition,
      };
    },
  });

const callNode = (
  name: string,
  namespace: Option.Option<string>,
  args: Args,
  given: UnknownFields,
): Expr.Node => {
  const parts: globalThis.Array<string | Expr.Node> = [];
  if (Option.isSome(namespace)) parts.push(Expr.identifier(namespace.value), ".");
  parts.push(Expr.identifier(name), "(");
  let first = true;
  Array.forEach(Record.toEntries(given), ([key, value]) => {
    if (value === undefined) return;
    const arg = args[key];
    if (!arg) throw new DeclarationError({ message: `Function ${name} has no argument ${key}` });
    if (!first) parts.push(", ");
    first = false;
    parts.push(
      Expr.identifier(key),
      " => ",
      Expr.isExpr(value) ? value.node : Expr.param(value, codecOf(arg)),
    );
  });
  parts.push(")");
  return Expr.raw(...parts);
};

const callable = <F extends object>(
  name: string,
  namespace: Option.Option<string>,
  args: Args,
  returns: AnyCodec,
  definition: SchemaObject.Definition,
  fields: F,
) => {
  const fn = (given: UnknownFields = {}) =>
    Expr.make(callNode(name, namespace, args, given), returns);
  Object.defineProperty(fn, "name", { value: name });
  return Object.assign(fn, fields, {
    namespace: Option.getOrUndefined(namespace),
    args,
    [SchemaObject.TypeId]: definition,
  });
};

/**
 * Declare a function.
 *
 * With a declaration and a body callback, it is typed: the callback gets
 * the arguments as expressions and returns a `Body` (`Function.sql(...)`,
 * `Plpgsql.block(...)`), and the result is callable in queries. With
 * `FunctionOptions`, everything is a string, as before.
 */
export function make<const A extends Args = {}, Ret extends AnyBuilder = never>(
  name: string,
  declaration: Declaration<A, Ret>,
  body: (args: ArgExprs<A>) => Body<Returns<Ret>>,
): TypedFunction<A, Returns<Ret>>;
export function make(name: string, options: FunctionOptions): PgFunction;
export function make(
  name: string,
  options: FunctionOptions | Declaration<Args, AnyBuilder>,
  body?: (args: ArgExprs<Args>) => Body<unknown>,
): PgFunction {
  if (body === undefined) {
    // SAFETY: the overloads take a body only with a declaration, so without one these are options.
    return makeUntyped(name, options as FunctionOptions);
  }
  // SAFETY: the overloads take a body only with a declaration.
  const currentOptions = options as Declaration<Args, AnyBuilder>;
  const args = currentOptions.args ?? {};
  const exprs = Record.fromEntries(
    Record.toEntries(args).map(([key, anyBuilder]) => [
      key,
      Expr.make(argRef(name, key), codecOf(anyBuilder)),
    ]),
  );
  const built = body(exprs);
  // SAFETY: `callable` builds the function from its declaration; the overloads state its precise
  // type.
  return callable(
    name,
    Option.fromUndefinedOr(currentOptions.namespace),
    args,
    // SAFETY: a function without `returns` returns `void`, which decodes as nothing in particular.
    currentOptions.returns ? codecOf(currentOptions.returns) : (Schema.Unknown as AnyCodec),
    declare(
      name,
      currentOptions,
      currentOptions.returns ? currentOptions.returns.config.sqlType : "void",
      built,
    ),
    {},
  ) as any;
}

// ---------------------------------------------------------------------------
// Set-returning functions
// ---------------------------------------------------------------------------

/** The rows a set-returning function returns: columns by name, or a table's rows. */
export type TableReturns = { readonly [name: string]: AnyBuilder } | Table.AnyTable;

/** A set-returning function's row. */
export type RowOf<R extends TableReturns> = R extends Table.AnyTable
  ? Table.Select<R>
  : { readonly [K in keyof R]: TypeOf<R[K]> };

/** The tables a call's arguments read: a lateral source depends on them. */
type CallDeps<C> = Exclude<CallTables<C>, PostgresOnly>;

/**
 * A set-returning function: a schema object, and a source for `from` and
 * joins, called with an alias and named arguments. Arguments that read
 * another table's columns make it a lateral source (`innerJoinLateral`).
 */
export type TableFunction<A extends Args, Row> = PgFunction & {
  readonly args: A;
} & ({} extends CallArgs<A>
    ? {
        <const Al extends string>(alias: Al): Query.Derived<Al, Row, never, "postgres">;
        <const Al extends string, const C extends CallArgs<A>>(
          alias: Al,
          args: C,
        ): Query.Derived<Al, Row, CallDeps<C>, "postgres">;
      }
    : {
        <const Al extends string, const C extends CallArgs<A>>(
          alias: Al,
          args: C,
        ): Query.Derived<Al, Row, CallDeps<C>, "postgres">;
      });

/** A set-returning function's declaration: `returns` is its row. */
export interface TableDeclaration<A extends Args, R extends TableReturns> extends Omit<
  Declaration<A>,
  "returns"
> {
  /** `RETURNS TABLE (...)` from columns, or `RETURNS SETOF table` from a table. */
  readonly returns: R;
  /** `ROWS n`: how many rows the planner expects. */
  readonly rows?: number;
}

/**
 * Declare a set-returning function (`RETURNS TABLE (...)` or `RETURNS SETOF
 * table`), queried as a typed source:
 *
 *     const postsBy = Function.table("posts_by", {
 *       args: { author: Column.integer() },
 *       returns: { id: Column.integer(), title: Column.text() },
 *       volatility: "stable",
 *     }, ({ author }) => Function.sql(
 *       Query.unbound.select({ id: posts.id, title: posts.title }).from(posts).where(eq(posts.authorId, author)),
 *     ))
 *
 *     const p = postsBy("p", { author: 1 })
 *     db.select({ title: p.title }).from(p)   // { title: string }[]
 *
 * A PL/pgSQL body adds rows with `Plpgsql.returnQuery(...)`. The columns a
 * SQL body selects must match `returns` in order; Postgres checks it when
 * the function is created.
 */
export const table = <const A extends Args = {}, const R extends TableReturns = TableReturns>(
  name: string,
  declaration: TableDeclaration<A, R>,
  body: (args: ArgExprs<A>) => Body<unknown>,
): TableFunction<A, RowOf<R>> => {
  // SAFETY: a declaration without `args` takes none, and the empty record has every key of none.
  const args = declaration.args ?? ({} as A);
  // SAFETY: each argument expression is built from its declared builder, keyed as `ArgExprs<A>`
  // keys them.
  const exprs = Record.fromEntries(
    Record.toEntries(args).map(([key, anyBuilder]) => [
      key,
      Expr.make(argRef(name, key), codecOf(anyBuilder)),
    ]),
  ) as ArgExprs<A>;
  const built = body(exprs);
  const returns = declaration.returns;
  const fields: globalThis.Record<string, AnyCodec> = {};
  let returnsSql: (dialect: Dialect.Dialect) => string;
  const extra: globalThis.Array<object> = [];
  if (Table.isTable(returns)) {
    const metaResult = Table.meta(returns);
    Array.forEach(Record.toEntries(metaResult.columns), ([key, anyColumn]) => {
      fields[key] = anyColumn.schema;
    });
    returnsSql = (dialect) =>
      `SETOF ${Dialect.quoteQualified(dialect, Option.fromUndefinedOr(metaResult.namespace), metaResult.sqlName)}`;
    extra.push(returns);
  } else {
    // SAFETY: a set-returning function's `returns` is a table or a record of column builders, and
    // the table was handled above.
    const columns = returns as Readonly<globalThis.Record<string, AnyBuilder>>;
    Array.forEach(Record.toEntries(columns), ([key, anyBuilder]) => {
      fields[key] = codecOf(anyBuilder);
      extra.push(...anyBuilder.config.dependsOn);
    });
    returnsSql = (dialect) =>
      `TABLE(${Record.toEntries(columns)
        .map(([key, anyBuilder]) => `${dialect.quote(key)} ${anyBuilder.config.sqlType}`)
        .join(", ")})`;
  }
  const { returns: _, rows, ...rest } = declaration;
  const definition = declare(name, rest, "", built, extra);
  const withReturns: SchemaObject.Definition = {
    ...definition,
    snapshot: (ctx) => {
      const snapshotResult = definition.snapshot(ctx);
      return {
        ...snapshotResult,
        definition: {
          // SAFETY: `declare` snapshots a function, whose definition is a `FunctionDefinition`.
          ...(snapshotResult.definition as FunctionDefinition),
          returns: returnsSql(ctx.dialect),
          ...definedKeys({ rows }),
        },
      };
    },
  };
  const columnNames = Record.keys(fields).map((key) => Expr.identifier(key));
  const fn = (alias: string, given: UnknownFields = {}) => {
    const call = callNode(name, Option.fromUndefinedOr(declaration.namespace), args, given);
    const names: globalThis.Array<string | Expr.Node> = [];
    columnNames.forEach((columnName, index) =>
      names.push(...(index ? [", ", columnName] : [columnName])),
    );
    return Table.unsafeMakeDerived(alias, fields, {
      sqlName: "",
      // Postgres only: compiling it for SQLite throws.
      source: Expr.variant({
        postgres: Expr.raw(call, " AS ", Expr.identifier(alias), "(", ...names, ")"),
      }),
    });
  };
  Object.defineProperty(fn, "name", { value: name });
  // SAFETY: the callable is a `TableFunction`: a function from an alias and arguments to a source,
  // with its declaration attached.
  return Object.assign(fn, {
    namespace: declaration.namespace,
    args,
    [SchemaObject.TypeId]: withReturns,
  }) as never;
};

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/** A procedure: a schema object, run with `Function.call`. */
export interface Procedure<A extends Args> extends PgFunction {
  readonly args: A;
  readonly procedure: true;
}

/** A procedure's declaration: no return type, and no function-only options. */
export interface ProcedureDeclaration<A extends Args> {
  readonly args?: A;
  readonly security?: "invoker" | "definer";
  readonly set?: Readonly<globalThis.Record<string, string>>;
  readonly dependsOn?: ReadonlyArray<object>;
  readonly namespace?: string;
}

/**
 * Declare a procedure (`CREATE PROCEDURE`). Unlike a function, a procedure
 * can `COMMIT` and `ROLLBACK` inside its body (when called outside a
 * transaction block). Run it with `Function.call`.
 *
 *     const archive = Function.procedure("archive_old", { args: { days: Column.integer() } },
 *       ({ days }) => Plpgsql.block([...]))
 *     yield* Function.call(archive, { days: 30 })
 */
export const procedure = <const A extends Args = {}>(
  name: string,
  declaration: ProcedureDeclaration<A>,
  body: (args: ArgExprs<A>) => Body<unknown>,
): Procedure<A> => {
  // SAFETY: a declaration without `args` takes none, and the empty record has every key of none.
  const args = declaration.args ?? ({} as A);
  // SAFETY: each argument expression is built from its declared builder, keyed as `ArgExprs<A>`
  // keys them.
  const exprs = Record.fromEntries(
    Record.toEntries(args).map(([key, anyBuilder]) => [
      key,
      Expr.make(argRef(name, key), codecOf(anyBuilder)),
    ]),
  ) as ArgExprs<A>;
  const definition = declare(name, declaration, "", body(exprs));
  // SAFETY: the procedure's schema object is the declaration with its arguments, as `Procedure<A>`
  // states.
  return SchemaObject.make(
    {
      ...definition,
      kind: "procedure",
      snapshot: (ctx) => {
        const snapshotResult = definition.snapshot(ctx);
        // SAFETY: `declare` snapshots a function, whose definition is a `FunctionDefinition`.
        const {
          returns: _r,
          volatility: _v,
          ...rest
        } = snapshotResult.definition as FunctionDefinition;
        return { ...snapshotResult, definition: rest };
      },
    },
    { name, namespace: declaration.namespace, args, procedure: true as const },
  ) as Procedure<A>;
};

/**
 * `CALL procedure(name => value, ...)`. Values are written as literals,
 * encoded with each argument's type.
 */
export const call = <A extends Args>(
  proc: Procedure<A>,
  ...args: {} extends CallArgs<A> ? [args?: CallArgs<A>] : [args: CallArgs<A>]
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (client) =>
    Effect.asVoid(
      client.unsafe(
        `CALL ${new Dialect.Compiler(Dialect.postgres, true).node(
          callNode(
            proc.name,
            Option.fromUndefinedOr(proc.namespace),
            proc.args,
            // SAFETY: `call`'s signature types the arguments by the procedure's declaration.
            (args[0] ?? {}) as MutableFields,
          ),
        )}`,
      ).withoutTransform,
    ),
  );

// ---------------------------------------------------------------------------
// Assignable references (variables, NEW)
// ---------------------------------------------------------------------------

export const VarTypeId: unique symbol = Symbol.for("effect-orm-pg/Function/Var");
export type VarTypeId = typeof VarTypeId;

/** Something a `T` can be written to: a variable whose type includes `T`. */
export interface Writable<T> {
  /** A nullable target takes its value with or without the `Option`. */
  readonly [VarTypeId]: { readonly In: (_: Table.WriteValue<T>) => void };
}

/** An assignable reference, such as a PL/pgSQL variable or a field of `NEW`. */
export interface Var<in out T> extends Expr.Expr<T>, Writable<T> {}

export const makeVar = <T>(node: Expr.Node, schema: AnyCodec): Var<T> => ({
  ...Expr.make<T>(node, schema),
  [VarTypeId]: { In: () => undefined },
});

export const isVar = (input: unknown): input is Var<unknown> =>
  Expr.isExpr(input) && VarTypeId in input;

// ---------------------------------------------------------------------------
// Trigger functions
// ---------------------------------------------------------------------------

export type TriggerEvent = "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE";
export type ForEach = "ROW" | "STATEMENT";

export const RowRefTypeId: unique symbol = Symbol.for("effect-orm-pg/Function/RowRef");
export type RowRefTypeId = typeof RowRefTypeId;

/** A whole trigger row (`NEW` or `OLD`), which a row trigger may return. */
export interface RowRef<out T extends Table.AnyTable> {
  readonly [RowRefTypeId]: { readonly table: T; readonly node: Expr.Node };
}

export const isRowRef = (input: unknown): input is RowRef<Table.AnyTable> =>
  Predicate.isObjectOrArray(input) && RowRefTypeId in input;

type ColumnTypes<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Columns<T>]: Table.ColumnType<Table.Columns<T>[K]>;
};

/** `NEW`: its fields can be assigned in a BEFORE trigger. */
export type NewRow<T extends Table.AnyTable> = RowRef<T> & {
  readonly [K in keyof ColumnTypes<T>]: Var<ColumnTypes<T>[K]>;
};

/** `OLD`: read only. */
export type OldRow<T extends Table.AnyTable> = RowRef<T> & {
  readonly [K in keyof ColumnTypes<T>]: Expr.Expr<ColumnTypes<T>[K]>;
};

type Only<E, Allowed> = [Exclude<E, Allowed>] extends [never] ? true : false;

/**
 * What a trigger function's body sees. `NEW` exists when every event has
 * one (INSERT, UPDATE), `OLD` likewise (UPDATE, DELETE); neither on
 * statement-level triggers. Narrow by event with `Plpgsql.onEvent`.
 */
export type TriggerContext<T extends Table.AnyTable, E extends TriggerEvent, F extends ForEach> = {
  readonly table: T;
  readonly events: ReadonlyArray<E>;
  readonly forEach: F;
  /** The event that fired the trigger. */
  readonly TG_OP: Expr.Expr<E>;
  readonly TG_WHEN: Expr.Expr<"BEFORE" | "AFTER" | "INSTEAD OF">;
  readonly TG_TABLE_NAME: Expr.Expr<string>;
  readonly TG_TABLE_SCHEMA: Expr.Expr<string>;
  /** The trigger's name. */
  readonly TG_NAME: Expr.Expr<string>;
} & (F extends "ROW"
  ? (Only<E, "INSERT" | "UPDATE"> extends true ? { readonly NEW: NewRow<T> } : {}) &
      (Only<E, "UPDATE" | "DELETE"> extends true ? { readonly OLD: OldRow<T> } : {})
  : {});

export type AnyTriggerContext = TriggerContext<Table.AnyTable, TriggerEvent, ForEach>;

/** What a trigger body returns: a row (`NEW`, `OLD`), or NULL to skip the row. */
export type TriggerResult<T extends Table.AnyTable> = RowRef<T> | Option.Option<never> | void;

const rowRef = (target: Table.AnyTable, name: "new" | "old", assignable: boolean) => ({
  [RowRefTypeId]: { table: target, node: Expr.identifier(name) },
  ...Record.fromEntries(
    Record.values(Table.meta(target).columns).map((col) => {
      const node = Expr.raw(Expr.identifier(name), ".", Expr.identifier(col.name));
      return [
        col.key,
        assignable ? makeVar(node, col.schema) : Expr.make(node, col.schema),
      ] as const;
    }),
  ),
});

// SAFETY: trigger variables (`TG_OP`, `TG_TABLE_NAME`, ...) are text.
const special = <T>(name: string) => Expr.make<T>(Expr.raw(name), Schema.String as AnyCodec);

/** @internal The context a trigger body gets. */
export const triggerContext = (
  target: Table.AnyTable,
  events: ReadonlyArray<TriggerEvent>,
  forEach: ForEach,
): AnyTriggerContext =>
  // SAFETY: the context has the table, events and trigger variables, and `NEW` / `OLD` exactly when
  // the trigger fires per row, as `TriggerContext` states.
  ({
    table: target,
    events,
    forEach,
    TG_OP: special("TG_OP"),
    TG_WHEN: special("TG_WHEN"),
    TG_TABLE_NAME: special("TG_TABLE_NAME"),
    TG_TABLE_SCHEMA: special("TG_TABLE_SCHEMA"),
    TG_NAME: special("TG_NAME"),
    ...definedKeys({
      NEW: forEach === "ROW" ? rowRef(target, "new", true) : undefined,
      OLD: forEach === "ROW" ? rowRef(target, "old", false) : undefined,
    }),
  }) as any;

/** The context for one of its events, as when `TG_OP` is that event. */
// SAFETY: narrowing changes only `events`, which holds just `event`, one of `E`.
export const narrow = <
  T extends Table.AnyTable,
  E extends TriggerEvent,
  F extends ForEach,
  K extends E,
>(
  ctx: TriggerContext<T, E, F>,
  event: K,
): TriggerContext<T, K, F> => ({ ...ctx, events: [event] }) as any;

export interface TriggerInfo<T extends Table.AnyTable, E extends TriggerEvent, F extends ForEach> {
  readonly table: T;
  readonly events: ReadonlyArray<E>;
  readonly forEach: F;
}

/** A trigger function written for one table and some of its events. */
export interface TriggerFunction<
  T extends Table.AnyTable,
  E extends TriggerEvent,
  F extends ForEach = "ROW",
> extends PgFunction {
  readonly trigger: TriggerInfo<T, E, F>;
}

export type TriggerDeclaration<
  T extends Table.AnyTable,
  E extends TriggerEvent,
  F extends ForEach,
> = Omit<Declaration<{}>, "args" | "returns" | "strict"> & {
  readonly table: T;
  readonly events: ReadonlyArray<E>;
  /** `ROW` (the default) or `STATEMENT`. */
  readonly forEach?: F;
};

/**
 * A trigger function, `RETURNS trigger`.
 *
 * With a declaration naming the table and events, the body is typed:
 *
 *     const touch = Function.trigger("posts_touch", { table: posts, events: ["UPDATE"] }, ({ NEW }) =>
 *       Plpgsql.block([Plpgsql.assign(NEW.updatedAt, now()), Plpgsql.return(NEW)]))
 *
 * and `Trigger.make` checks it is attached to that table, for those events.
 * With a string, the body is PL/pgSQL text, as before.
 */
export function trigger<
  T extends Table.AnyTable,
  const E extends TriggerEvent,
  F extends ForEach = "ROW",
>(
  name: string,
  declaration: TriggerDeclaration<T, E, F>,
  body: (ctx: TriggerContext<T, E, F>) => Body<TriggerResult<T>>,
): TriggerFunction<T, E, F>;
export function trigger(
  name: string,
  body: string,
  options?: {
    readonly dependsOn?: ReadonlyArray<object>;
    readonly namespace?: string;
  },
): PgFunction;
export function trigger(
  name: string,
  declaration: string | TriggerDeclaration<Table.AnyTable, TriggerEvent, ForEach>,
  body?:
    | ((ctx: AnyTriggerContext) => Body<unknown>)
    | { readonly dependsOn?: ReadonlyArray<object>; readonly namespace?: string },
): PgFunction {
  if (Predicate.isString(declaration))
    return makeUntyped(name, {
      returns: "trigger",
      language: "plpgsql",
      body: declaration,
      // Spreading the options, or nothing when they were left out.
      // SAFETY: with a string body, the third argument is the options, or nothing.
      ...(body as { readonly dependsOn?: ReadonlyArray<object>; readonly namespace?: string }),
    });
  const forEach = declaration.forEach ?? "ROW";
  // SAFETY: with a declaration, the overloads take a body function of the trigger context.
  const built = (body as (ctx: AnyTriggerContext) => Body<unknown>)(
    triggerContext(declaration.table, declaration.events, forEach),
  );
  const info: TriggerInfo<Table.AnyTable, TriggerEvent, ForEach> = {
    table: declaration.table,
    events: declaration.events,
    forEach,
  };
  return SchemaObject.make(declare(name, declaration, "trigger", built, [declaration.table]), {
    name,
    ...definedKeys({ namespace: declaration.namespace }),
    trigger: info,
  });
}
