/**
 * Typed PL/pgSQL bodies, for `Function.make` and `Function.trigger`.
 *
 * A body is a block of statements, and statements are values: control flow
 * is combinators, variables come from `declare`, and queries built with
 * `Query.unbound` are statements too (a SELECT on its own is `PERFORM`ed).
 *
 *     const q = Query.unbound
 *
 *     const audit = Function.trigger("posts_audit", { table: posts, events: ["INSERT", "UPDATE"] }, (t) =>
 *       Plpgsql.block([
 *         Plpgsql.onEvent(t, {
 *           INSERT: ({ NEW }) => [q.insert(postLog).values({ postId: NEW.id, action: "created" })],
 *           UPDATE: ({ NEW, OLD }) => [
 *             Plpgsql.if(ne(NEW.title, OLD.title), [
 *               q.insert(postLog).values({ postId: NEW.id, action: "renamed" }),
 *             ]),
 *           ],
 *         }),
 *         Plpgsql.return(Option.none()),
 *       ]))
 *
 *     const reserve = Function.make("reserve", {
 *       args: { item: Column.integer(), wanted: Column.integer() },
 *       returns: Column.integer(),
 *     }, ({ item, wanted }) =>
 *       Plpgsql.block({ declare: { onHand: Column.integer().nullable() } }, ({ onHand }) => [
 *         Plpgsql.into(q.select({ n: stock.quantity }).from(stock).where(eq(stock.itemId, item)), { n: onHand }),
 *         Plpgsql.if(lt(onHand, wanted), [Plpgsql.raise.exception`only ${onHand} left`.with({ errcode: "P0001" })]),
 *         Plpgsql.return(wanted),
 *       ]))
 *
 * Each statement carries the type it returns (`Plpgsql.return(x)` is a
 * `Statement<typeof x>`), so the block's return type is checked against the
 * function's `returns`.
 *
 * Variables and arguments are written qualified (`"_b1"."total"`,
 * `"reserve"."item"`), and bodies start with `#variable_conflict use_column`,
 * so a variable never collides with a column of the same name inside a
 * query. (In `Plpgsql.raw` SQL, qualify variables too: a bare name that is
 * also a column means the column.)
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type * as Effect from "effect/Effect";
import { cast } from "effect/Function";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Dialect, Expr, Query, type Table } from "@thomasfosterau/effect-orm";
import type { AnyCodec } from "@thomasfosterau/effect-orm/Column";
import * as Function from "./Function.ts";
import { nullable, type OrNullable } from "@thomasfosterau/effect-orm/Expr";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import { definedEntries } from "@thomasfosterau/effect-orm/internal/defined";

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export const StatementTypeId: unique symbol = Symbol.for("effect-orm-pg/Plpgsql/Statement");
export type StatementTypeId = typeof StatementTypeId;

interface RenderContext {
  readonly dialect: Dialect.Dialect;
  readonly expr: (node: Expr.Node) => string;
  readonly sources: MutableHashSet.MutableHashSet<string>;
}

/** A PL/pgSQL statement. `R` is what it returns, if it is (or holds) a `RETURN`. */
export interface Statement<out R = never> {
  readonly [StatementTypeId]: {
    readonly R: (_: never) => R;
    /** Its lines, without indentation. */
    readonly render: (ctx: RenderContext) => ReadonlyArray<string>;
  };
}

/** Anything a statement list holds: statements, and queries from `Query.unbound`. */
export type Stmt = Statement<unknown> | Query.Embeddable;

/** The union of what the statements in a list return. */
export type ResultOf<S> = S extends Statement<infer R> ? R : never;

type Results<S extends ReadonlyArray<Stmt>> = ResultOf<S[number]>;

// SAFETY: the result type is a phantom: nothing reads it at run time.
const statement = <R = never>(
  render: (ctx: RenderContext) => ReadonlyArray<string>,
): Statement<R> => ({ [StatementTypeId]: { R: undefined as never, render } });

export const isStatement = <A>(input: A): input is A & Statement<unknown> =>
  Predicate.isObjectOrArray(input) && StatementTypeId in input;

const indent = (lines: ReadonlyArray<string>): globalThis.Array<string> =>
  lines.map((line) => `  ${line}`);

const embed = (ctx: RenderContext, embeddable: Query.Embeddable): Query.Embedded => {
  const embedded = embeddable[Query.EmbedId]();
  Array.forEach(embedded.sources, (source) => {
    MutableHashSet.add(ctx.sources, source);
  });
  return embedded;
};

const performSql = (sql: string): string =>
  sql.startsWith("SELECT ")
    ? `PERFORM ${sql.slice("SELECT ".length)}`
    : `PERFORM * FROM (${sql}) AS "_"`;

const renderStmt = (ctx: RenderContext, stmt: Stmt): ReadonlyArray<string> => {
  if (isStatement(stmt)) return stmt[StatementTypeId].render(ctx);
  const embedded = embed(ctx, stmt);
  const sql = embedded.sql(ctx.dialect);
  return [`${embedded.kind === "select" ? performSql(sql) : sql};`];
};

const renderList = (ctx: RenderContext, list: ReadonlyArray<Stmt>): globalThis.Array<string> =>
  Array.isReadonlyArrayEmpty(list) ? ["NULL;"] : list.flatMap((stmt) => renderStmt(ctx, stmt));

/** Bare values become literals encoded with `schema`; expressions are inlined. */
const operand = (value: unknown, schema: AnyCodec): Expr.Node =>
  Expr.isExpr(value) ? value.node : Expr.param(value, schema);

const literalOf = (value: string | number | boolean | bigint | Option.Option<never>): Expr.Node =>
  // SAFETY: widens the codec to the untyped one parameters take; a literal binds as it is.
  Option.isOption(value) ? Expr.raw("NULL") : Expr.param(value, Schema.Unknown as AnyCodec);

// ---------------------------------------------------------------------------
// Names: labels and loop variables
// ---------------------------------------------------------------------------

// Labels are made unique while statements are built, then renumbered in the
// order they appear when the body renders, so the SQL does not depend on how
// many bodies were built before this one.
// Labels are `_b1`, `_b2`..., loop records `_r1`, `_r2`...
let nextToken = 0;
const token = (kind: "b" | "r" = "b") => `\u0001${kind}${nextToken++}\u0001`;
// oxlint-disable-next-line no-control-regex -- the tokens are made of control characters
const TOKEN = /\u0001([br])\d+\u0001/g;

const renumber = (text: string): string => {
  const names = MutableHashMap.empty<string, string>();
  const counts = { b: 0, r: 0 };
  return text.replace(TOKEN, (target, kind: "b" | "r") =>
    Option.getOrElse(MutableHashMap.get(names, target), () => {
      const name = `_${kind}${++counts[kind]}`;
      MutableHashMap.set(names, target, name);
      return name;
    }),
  );
};

const LABEL = /^[a-z_][a-z0-9_]*$/;
const endLabelled = (keyword: string, label: Option.Option<string>) =>
  Option.match(label, { onNone: () => `${keyword};`, onSome: (line) => `${keyword} ${line};` });
const checkLabel = (label?: string): Option.Option<string> => {
  if (label !== undefined && !LABEL.test(label))
    throw new DeclarationError({
      message: `Invalid PL/pgSQL label ${jsonText(label)}: use [a-z_][a-z0-9_]*`,
    });
  return Option.fromUndefinedOr(label);
};

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

/** Variables, by name, typed by column builders. A NOT NULL variable needs a default. */
export type Declarations = { readonly [name: string]: Function.AnyBuilder };

type CheckDeclarations<D extends Declarations> = {
  readonly [K in keyof D]: D[K] extends { readonly _NotNull: true; readonly _HasDefault: false }
    ? "A NOT NULL variable needs a default: add .default(...) or .nullable()"
    : D[K];
};

export type Variables<D extends Declarations> = {
  readonly [K in keyof D]: Function.Var<Function.TypeOf<D[K]>>;
};

/**
 * Exception handlers, by condition: a condition name (`unique_violation`,
 * `others`...), several joined with ` or `, or a five-character SQLSTATE.
 * Inside, `sqlstate` and `sqlerrm` describe the error.
 */
export type Handlers = { readonly [condition: string]: ReadonlyArray<Stmt> };

export interface BlockOptions<D extends Declarations, H extends Handlers> {
  readonly declare?: D & CheckDeclarations<D>;
  readonly exception?: H;
  /** A label, to `exit` the block or qualify its variables yourself. */
  readonly label?: string;
}

/** A block: the body of a function, or a statement inside one. */
export interface Block<out R> extends Statement<R>, Function.Body<R> {}

const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;
const CONDITION = /^[a-z_]+$/;

const renderCondition = (dialect: Dialect.Dialect, condition: string): string =>
  condition
    .split(/\s+or\s+/i)
    .map((part) => {
      if (SQLSTATE.test(part)) return `SQLSTATE ${dialect.literal(part)}`;
      if (CONDITION.test(part)) return part;
      throw new DeclarationError({ message: `Invalid exception condition ${jsonText(part)}` });
    })
    .join(" OR ");

const makeBlock = <R>(
  label: Option.Option<string>,
  declarations: ReadonlyArray<readonly [string, Function.AnyBuilder]>,
  body: ReadonlyArray<Stmt>,
  handlers?: Handlers,
): Block<R> => {
  const render = (ctx: RenderContext, top: boolean): ReadonlyArray<string> => {
    const lines: globalThis.Array<string> = [];
    if (Option.isSome(label)) lines.push(`<<${label.value}>>`);
    if (declarations.length) {
      lines.push("DECLARE");
      Array.forEach(declarations, ([name, anyBuilder]) => {
        const defaultSql = anyBuilder.config.defaultValue
          ? ctx.dialect.literal(
              Schema.encodeUnknownSync(anyBuilder.schema)(anyBuilder.config.defaultValue.value),
            )
          : anyBuilder.config.defaultSql;
        const notNull = anyBuilder.config.notNull && defaultSql !== undefined ? " NOT NULL" : "";
        lines.push(
          `  ${ctx.dialect.quote(name)} ${anyBuilder.config.sqlType}${notNull}${defaultSql === undefined ? "" : ` := ${defaultSql}`};`,
        );
      });
    }
    lines.push("BEGIN", ...indent(renderList(ctx, body)));
    if (handlers && Record.keys(handlers).length) {
      lines.push("EXCEPTION");
      Array.forEach(Record.toEntries(handlers), ([condition, list]) => {
        lines.push(
          `  WHEN ${renderCondition(ctx.dialect, condition)} THEN`,
          ...indent(indent(renderList(ctx, list))),
        );
      });
    }
    lines.push(top ? "END" : endLabelled("END", label));
    return lines;
  };
  const renderTop = (dialect: Dialect.Dialect) => {
    const ctx = context(dialect);
    // Arguments and variables are always written qualified, so a bare name
    // in a query is a column: `use_column` stops it clashing with one.
    const lines = ["#variable_conflict use_column", ...render(ctx, true)];
    return { text: renumber(lines.join("\n")), sources: ctx.sources };
  };
  return {
    // SAFETY: the result types are phantoms: nothing reads them at run time.
    [StatementTypeId]: { R: undefined as never, render: (ctx) => render(ctx, false) },
    // SAFETY: the result types are phantoms: nothing reads them at run time.
    [Function.BodyTypeId]: { R: undefined as never },
    language: "plpgsql",
    render: (dialect) => renderTop(dialect).text,
    sources: () => [...renderTop(Dialect.postgres).sources],
  };
};

const context = (dialect: Dialect.Dialect): RenderContext => {
  const sources = MutableHashSet.empty<string>();
  return {
    dialect,
    sources,
    expr: (node) => {
      Expr.subquerySources(node, sources);
      return new Dialect.Compiler(dialect, true).node(node);
    },
  };
};

/**
 * A block of statements: a function body, or a nested block.
 *
 *     Plpgsql.block([Plpgsql.assign(NEW.updatedAt, now()), Plpgsql.return(NEW)])
 *
 *     Plpgsql.block({ declare: { total: Column.integer().default(0) } }, ({ total }) => [...])
 *
 *     Plpgsql.block({ exception: { unique_violation: [Plpgsql.return(false)] } }, () => [...])
 */
export function block<const S extends ReadonlyArray<Stmt>>(statements: S): Block<Results<S>>;
export function block<
  const D extends Declarations = {},
  const H extends Handlers = {},
  const S extends ReadonlyArray<Stmt> = [],
>(
  options: BlockOptions<D, H>,
  body: (variables: Variables<D>) => S,
): Block<Results<S> | Results<H[keyof H]>>;
export function block(
  first: ReadonlyArray<Stmt> | BlockOptions<Declarations, Handlers>,
  body?: (variables: Variables<Declarations>) => ReadonlyArray<Stmt>,
): Block<unknown> {
  if (globalThis.Array.isArray(first)) {
    // SAFETY: an array first argument is the block's statements (`Array.isArray` does not narrow
    // a readonly array).
    return makeBlock(Option.none(), [], first as ReadonlyArray<Stmt>);
  }
  // SAFETY: what is left of the union is the block's options.
  const options = first as BlockOptions<Declarations, Handlers>;
  const declarations = Record.toEntries<string, Function.AnyBuilder>(options.declare ?? {});
  const label = Option.orElse(checkLabel(options.label), () =>
    declarations.length ? Option.some(token()) : Option.none(),
  );
  const vars = Option.match(label, {
    onNone: () => ({}),
    onSome: (name) =>
      Record.fromEntries(
        declarations.map(([key, anyBuilder]) => [
          key,
          Function.makeVar(
            Expr.raw(Expr.identifier(name), ".", Expr.identifier(key)),
            anyBuilder.config.notNull ? anyBuilder.schema : nullable(anyBuilder.schema),
          ),
        ]),
      ),
  });
  // SAFETY: the variables are built from the declarations, keyed as `Variables` keys them.
  return makeBlock(label, declarations, body?.(vars as any) ?? [], options.exception);
}

// ---------------------------------------------------------------------------
// Assignment, RETURN, PERFORM, raw
// ---------------------------------------------------------------------------

/** `target := value`. The target is a variable or a field of `NEW`. */
export function assign<T>(target: Function.Var<T>, value: NoInfer<Table.WriteValue<T>>): Statement;
export function assign<T>(
  target: Function.Var<T>,
  value: Expr.Expr<NoInfer<Table.WriteValue<T>>, PostgresOnly>,
): Statement;
export function assign(target: Function.Var<unknown>, value: unknown): Statement {
  return statement((ctx) => [
    `${ctx.expr(target.node)} := ${ctx.expr(operand(value, target.schema))};`,
  ]);
}

function return_(): Statement<void>;
function return_(value: Option.Option<never>): Statement<Option.Option<never>>;
function return_<T extends Table.AnyTable>(row: Function.RowRef<T>): Statement<Function.RowRef<T>>;
function return_<T>(value: Expr.Expr<T, PostgresOnly>): Statement<T>;
function return_<const T extends string | number | boolean | bigint>(
  value: T,
): Statement<
  T extends string ? string : T extends number ? number : T extends boolean ? boolean : bigint
>;
function return_(value?: unknown): Statement<unknown> {
  return statement((ctx) => {
    if (value === undefined) return ["RETURN;"];
    if (Function.isRowRef(value)) return [`RETURN ${ctx.expr(value[Function.RowRefTypeId].node)};`];
    if (Expr.isExpr(value)) return [`RETURN ${ctx.expr(value.node)};`];
    // SAFETY: the overloads take nothing, a row reference, an expression or a literal, and the
    // others were handled above.
    return [`RETURN ${ctx.expr(literalOf(value as string | Option.Option<never>))};`];
  });
}

/**
 * `RETURN QUERY`: add a query's rows to a set-returning function's result
 * (see `Function.table`). The function goes on; a bare `return_()` ends it.
 */
export const returnQuery = (query: Query.Embeddable): Statement =>
  statement((ctx) => [`RETURN QUERY ${embed(ctx, query).sql(ctx.dialect)};`]);

/** `RETURN NEXT`: add one row to a set-returning function's result, from its output variables. */
export const returnNext: Statement = statement(() => ["RETURN NEXT;"]);

/** `PERFORM`: run a query or evaluate an expression, discarding the result. Sets `found`. */
export const perform = (value: Expr.AnyExpr | Query.Embeddable): Statement =>
  statement((ctx) => {
    if (Expr.isExpr(value)) return [`PERFORM ${ctx.expr(value.node)};`];
    const embedded = embed(ctx, value);
    const sql = embedded.sql(ctx.dialect);
    return [`${embedded.kind === "select" ? performSql(sql) : sql};`];
  });

/** A statement written as SQL: text, or `sql\`...\`` with typed interpolations. */
export const raw = (value: string | Expr.AnyExpr): Statement =>
  statement((ctx) => {
    const text = Predicate.isString(value) ? value : ctx.expr(value.node);
    return [text.trimEnd().endsWith(";") ? text.trim() : `${text.trim()};`];
  });

// ---------------------------------------------------------------------------
// Queries into variables, and loops over their rows
// ---------------------------------------------------------------------------

type QueryRow<Q> = Q extends { asEffect(): Effect.Effect<ReadonlyArray<infer R>, any, any> }
  ? R
  : never;

/** A query whose expressions read only tables it has. */
type Runnable<Q> =
  Q extends Effect.Effect<any, any, infer R>
    ? [Exclude<R, Query.UnboundQuery>] extends [never]
      ? unknown
      : "This query reads a table that is not in it."
    : unknown;

type Targets<Row> = { readonly [K in keyof Row]: Function.Writable<Row[K]> };

/**
 * `query INTO target, ...`: the first row's fields, by name, into variables
 * (or fields of `NEW`) whose types hold them. `strict` fails unless the
 * query returns exactly one row. Sets `found`.
 *
 *     Plpgsql.into(q.select({ n: count() }).from(comments).where(...), { n: total })
 *     Plpgsql.into(q.insert(posts).values({...}).returning({ id: posts.id }), { id: newId })
 */
export const into = <Q extends Query.Embeddable>(
  query: Q & Runnable<Q>,
  targets: Targets<QueryRow<Q>>,
  options?: { readonly strict?: boolean },
): Statement =>
  statement((ctx) => {
    const embedded = embed(ctx, query);
    const value = Record.filter(targets, Expr.isExpr);
    const missing = embedded.fields.filter(([key]) => !value[key]).map(([key]) => key);
    if (missing.length)
      throw new DeclarationError({ message: `Plpgsql.into: no target for ${missing.join(", ")}` });
    const list = embedded.fields
      .flatMap(([key]) => {
        const target = value[key];
        return target ? [ctx.expr(target.node)] : [];
      })
      .join(", ");
    return [`${embedded.sql(ctx.dialect)} INTO ${options?.strict ? "STRICT " : ""}${list};`];
  });

/** The fields of a row in a `forEach` loop. */
export type LoopRow<Row> = { readonly [K in keyof Row]: Expr.Expr<Row[K]> };

export interface LoopOptions {
  /** A label, for `exit` / `continue` of an outer loop. */
  readonly label?: string;
}

const loopLabel = (label?: string) => Option.getOrElse(checkLabel(label), () => token());

const renderLoop = (
  ctx: RenderContext,
  label: Option.Option<string>,
  head: string,
  body: ReadonlyArray<Stmt>,
): ReadonlyArray<string> => [
  ...Option.toArray(Option.map(label, (line) => `<<${line}>>`)),
  `${head}LOOP`,
  ...indent(renderList(ctx, body)),
  endLabelled("END LOOP", label),
];

/**
 * `FOR row IN query LOOP ... END LOOP`, with the row's fields typed from
 * the query's selection.
 */
export const forEach = <Q extends Query.Embeddable, const S extends ReadonlyArray<Stmt>>(
  query: Q & Runnable<Q>,
  body: (row: LoopRow<QueryRow<Q>>) => S,
  options?: LoopOptions,
): Statement<Results<S>> => {
  const embedded = query[Query.EmbedId]();
  const record = token("r");
  const row = Record.fromEntries(
    embedded.fields.map(([key, codec]) => [
      key,
      Expr.make(Expr.raw(Expr.identifier(record), ".", Expr.identifier(key)), codec),
    ]),
  );
  // SAFETY: the record's fields are the query's selection, as the callback's parameter type states.
  const list = body(row as any);
  const label = checkLabel(options?.label);
  return statement((ctx) => {
    const sql = embed(ctx, query).sql(ctx.dialect);
    const name = ctx.dialect.quote(record);
    return [
      "DECLARE",
      `  ${name} record;`,
      "BEGIN",
      ...indent(renderLoop(ctx, label, `FOR ${name} IN ${sql} `, list)),
      "END;",
    ];
  });
};

// SAFETY: widens the codec to the untyped one operands take.
const bound = (value: number | Expr.Expr<number, PostgresOnly>) =>
  operand(value, Schema.Int as AnyCodec);

/**
 * An integer `FOR` loop: `FOR i IN from..to [BY by] LOOP`, or downwards with
 * `reverse` (then `from` is the larger bound).
 */
function for_<const S extends ReadonlyArray<Stmt>>(
  range: {
    readonly from: number | Expr.Expr<number, PostgresOnly>;
    readonly to: number | Expr.Expr<number, PostgresOnly>;
    readonly by?: number | Expr.Expr<number, PostgresOnly>;
    readonly reverse?: boolean;
  } & LoopOptions,
  body: (i: Expr.Expr<number>) => S,
): Statement<Results<S>> {
  const label = loopLabel(range.label);
  const expr = Expr.make<number>(
    Expr.raw(Expr.identifier(label), ".", Expr.identifier("i")),
    // SAFETY: widens the codec to the untyped one expressions take.
    Expr.SqlInt as AnyCodec,
  );
  const list = body(expr);
  return statement((ctx) =>
    renderLoop(
      ctx,
      Option.some(label),
      `FOR "i" IN ${range.reverse ? "REVERSE " : ""}${ctx.expr(bound(range.from))}..${ctx.expr(bound(range.to))}${
        range.by === undefined ? "" : ` BY ${ctx.expr(bound(range.by))}`
      } `,
      list,
    ),
  );
}

/** `LOOP ... END LOOP`: until an `exit` (or `return`). */
export const loop = <const S extends ReadonlyArray<Stmt>>(
  body: S,
  options?: LoopOptions,
): Statement<Results<S>> => {
  const label = checkLabel(options?.label);
  return statement((ctx) => renderLoop(ctx, label, "", body));
};

/** `WHILE condition LOOP ... END LOOP`. */
function while_<const S extends ReadonlyArray<Stmt>>(
  condition: Expr.Predicate<PostgresOnly>,
  body: S,
  options?: LoopOptions,
): Statement<Results<S>> {
  const label = checkLabel(options?.label);
  return statement((ctx) => renderLoop(ctx, label, `WHILE ${ctx.expr(condition.node)} `, body));
}

const jump =
  (keyword: "EXIT" | "CONTINUE") =>
  (options?: {
    readonly when?: Expr.Predicate<PostgresOnly>;
    readonly label?: string;
  }): Statement => {
    const label = checkLabel(options?.label);
    return statement((ctx) => [
      `${keyword}${Option.match(label, { onNone: () => "", onSome: (line) => ` ${line}` })}${options?.when ? ` WHEN ${ctx.expr(options.when.node)}` : ""};`,
    ]);
  };

/** `EXIT [label] [WHEN condition]`: leave a loop (or a labelled block). */
export const exit = jump("EXIT");
const continue_ = jump("CONTINUE");

// ---------------------------------------------------------------------------
// IF and CASE
// ---------------------------------------------------------------------------

export interface If<out R> extends Statement<R> {
  readonly elsif: <const S extends ReadonlyArray<Stmt>>(
    condition: Expr.Predicate<PostgresOnly>,
    then: S,
  ) => If<R | Results<S>>;
  readonly else: <const S extends ReadonlyArray<Stmt>>(otherwise: S) => Statement<R | Results<S>>;
}

const makeIf = (
  branches: ReadonlyArray<readonly [Expr.Node, ReadonlyArray<Stmt>]>,
  otherwise?: ReadonlyArray<Stmt>,
): If<any> => {
  const statementResult = statement((ctx) => {
    const lines: globalThis.Array<string> = [];
    branches.forEach(([cond, list], index) => {
      lines.push(
        `${index === 0 ? "IF" : "ELSIF"} ${ctx.expr(cond)} THEN`,
        ...indent(renderList(ctx, list)),
      );
    });
    if (otherwise) lines.push("ELSE", ...indent(renderList(ctx, otherwise)));
    lines.push("END IF;");
    return lines;
  });
  return {
    ...statementResult,
    elsif: (condition, then) => makeIf([...branches, [condition.node, then]]),
    else: (list) => makeIf(branches, list),
  };
};

/** `IF condition THEN ... [ELSIF ...] [ELSE ...] END IF`. A NULL condition is false. */
function if_<const S extends ReadonlyArray<Stmt>>(
  condition: Expr.Predicate<PostgresOnly>,
  then: S,
): If<Results<S>> {
  return makeIf([[condition.node, then]]);
}

export interface Case<T, out R> extends Statement<R> {
  readonly when: <const S extends ReadonlyArray<Stmt>>(
    value: NoInfer<T> | ReadonlyArray<NoInfer<T>>,
    then: S,
  ) => Case<T, R | Results<S>>;
  readonly else: <const S extends ReadonlyArray<Stmt>>(otherwise: S) => Statement<R | Results<S>>;
}

const makeCase = (
  subject: Expr.AnyExpr,
  whens: ReadonlyArray<readonly [ReadonlyArray<unknown>, ReadonlyArray<Stmt>]>,
  otherwise?: ReadonlyArray<Stmt>,
): Case<any, any> => {
  const statementResult = statement((ctx) => [
    `CASE ${ctx.expr(subject.node)}`,
    ...whens.flatMap(([values, list]) => [
      `  WHEN ${values.map((value) => ctx.expr(Expr.bindTo(subject, value))).join(", ")} THEN`,
      ...indent(indent(renderList(ctx, list))),
    ]),
    ...(otherwise ? ["  ELSE", ...indent(indent(renderList(ctx, otherwise)))] : []),
    "END CASE;",
  ]);
  return {
    ...statementResult,
    when: (value, then) =>
      makeCase(
        subject,
        [...whens, [globalThis.Array.isArray(value) ? value : [value], then]],
        otherwise,
      ),
    else: (list) => makeCase(subject, whens, list),
  };
};

/**
 * `CASE subject WHEN value THEN ... END CASE`. Without `else`, a value no
 * branch matches raises `case_not_found`.
 */
function case_<T>(subject: Expr.Expr<T, PostgresOnly>): Case<T, never> {
  // SAFETY: a `CASE` with no branches yet has none of their result types.
  return makeCase(subject, []) as Case<T, never>;
}

// ---------------------------------------------------------------------------
// Triggers: narrowing by event
// ---------------------------------------------------------------------------

type EventHandlers<
  T extends Table.AnyTable,
  E extends Function.TriggerEvent,
  F extends Function.ForEach,
> = {
  readonly [K in E]?: (ctx: Function.TriggerContext<T, K, F>) => ReadonlyArray<Stmt>;
};

type HandlerResults<H> = {
  [K in keyof H]: H[K] extends (ctx: any) => infer S
    ? S extends ReadonlyArray<Stmt>
      ? Results<S>
      : never
    : never;
}[keyof H];

/**
 * `IF TG_OP = 'INSERT' THEN ... ELSIF TG_OP = 'UPDATE' THEN ...`, with each
 * branch's `NEW` and `OLD` typed for its event.
 */
export const onEvent = <
  T extends Table.AnyTable,
  E extends Function.TriggerEvent,
  F extends Function.ForEach,
  const H extends EventHandlers<T, E, F>,
>(
  ctx: Function.TriggerContext<T, E, F>,
  handlers: H,
): Statement<HandlerResults<H>> => {
  const branches = Struct.keys(handlers).map((event) => {
    const handler = handlers[event];
    // SAFETY: each handler is a function of the trigger context narrowed to its event, and `event`
    // is a key of `handlers`, so one of `E`.
    const list = (handler as (ctx: unknown) => ReadonlyArray<Stmt>)(
      Function.narrow(ctx, event as E),
    );
    return [Expr.raw("TG_OP = ", literalOf(event)), list] as const;
  });
  // SAFETY: the branches' results are the handlers' results, as `HandlerResults<H>` states.
  return makeIf(branches) as Statement<any>;
};

// ---------------------------------------------------------------------------
// RAISE
// ---------------------------------------------------------------------------

export type Level = "debug" | "log" | "info" | "notice" | "warning" | "exception";

export interface RaiseOptions {
  /** A condition name (`unique_violation`) or a SQLSTATE (`P0001`). */
  readonly errcode?: string;
  readonly detail?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
  readonly hint?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
  readonly column?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
  readonly constraint?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
  readonly table?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
  readonly schema?: string | Expr.Expr<OrNullable<string>, PostgresOnly>;
}

export interface Raise extends Statement {
  /** `USING ERRCODE = ..., DETAIL = ..., HINT = ...`. */
  readonly with: (options: RaiseOptions) => Raise;
}

const makeRaise = (
  level: Level,
  format: string,
  args: ReadonlyArray<unknown>,
  options: RaiseOptions,
): Raise => {
  const statementResult = statement((ctx) => {
    const using = definedEntries(options).map(
      // SAFETY: widens the codec to the untyped one operands take.
      ([key, value]) =>
        `${key.toUpperCase()} = ${ctx.expr(operand(value, Schema.String as AnyCodec))}`,
    );
    // SAFETY: widens the codec to the untyped one operands take.
    const params = args
      .map((arg) => `, ${ctx.expr(operand(arg, Schema.Unknown as AnyCodec))}`)
      .join("");
    return [
      `RAISE ${level.toUpperCase()} ${ctx.dialect.literal(format)}${params}${using.length ? ` USING ${using.join(", ")}` : ""};`,
    ];
  });
  return {
    ...statementResult,
    with: (more) => makeRaise(level, format, args, { ...options, ...more }),
  };
};

/** A message: a string, or a template whose interpolations become `%` parameters. */
export interface RaiseAt {
  (message: string): Raise;
  (
    strings: TemplateStringsArray,
    ...values: ReadonlyArray<Expr.AnyExpr | string | number | boolean>
  ): Raise;
}

const raiseAt =
  (level: Level): RaiseAt =>
  (message: string | TemplateStringsArray, ...values: ReadonlyArray<unknown>) => {
    if (Predicate.isString(message)) return makeRaise(level, message.replace(/%/g, "%%"), [], {});
    const format = message.map((text) => text.replace(/%/g, "%%")).join("%");
    return makeRaise(level, format, values, {});
  };

/**
 * `RAISE level 'message %', value`. `raise.exception` aborts the statement
 * (the error reaches the client as an `SqlError`, or `exception` handlers).
 *
 *     Plpgsql.raise.exception`post ${NEW.id} is locked`.with({ errcode: "P0001", hint: "unlock it first" })
 */
export const raise = {
  debug: raiseAt("debug"),
  log: raiseAt("log"),
  info: raiseAt("info"),
  notice: raiseAt("notice"),
  warning: raiseAt("warning"),
  exception: raiseAt("exception"),
} satisfies { readonly [L in Level]: RaiseAt };

/** Re-raise the error being handled, in an `exception` handler. */
export const reraise: Statement = statement(() => ["RAISE;"]);

// ---------------------------------------------------------------------------
// Special variables
// ---------------------------------------------------------------------------

/** `FOUND`: whether the last query (or `into`, `perform`) affected or returned a row. */
export const found: Expr.Expr<boolean> = Expr.make(Expr.raw("FOUND"), Expr.SqlBoolean);
/** `SQLSTATE` of the error, in an `exception` handler. */
export const sqlstate: Expr.Expr<string> = Expr.make(
  Expr.raw("SQLSTATE"),
  // SAFETY: widens the codec to the untyped one expressions take.
  Schema.String as AnyCodec,
);
/** `SQLERRM`, the error's message, in an `exception` handler. */
// SAFETY: widens the codec to the untyped one expressions take.
export const sqlerrm: Expr.Expr<string> = Expr.make(Expr.raw("SQLERRM"), Schema.String as AnyCodec);

/** `GET DIAGNOSTICS target = ROW_COUNT`: the rows the last query processed. */
export const rowCount = (target: Function.Writable<number>): Statement =>
  statement((ctx) => [
    // SAFETY: every `Writable` this module hands out is a variable or a field of NEW, both expressions.
    `GET DIAGNOSTICS ${ctx.expr(cast<Function.Writable<number>, Expr.AnyExpr>(target).node)} = ROW_COUNT;`,
  ]);

export {
  case_ as case,
  continue_ as continue,
  for_ as for,
  if_ as if,
  return_ as return,
  while_ as while,
};
