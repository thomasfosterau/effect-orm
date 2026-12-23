/**
 * User-defined aggregates (`CREATE AGGREGATE`), callable in queries like
 * the built-in ones: with `.filter(...)` and `.over(...)`.
 *
 *     const add = Function.make("int_add", {
 *       args: { state: Column.bigint(), v: Column.integer() },
 *       returns: Column.bigint(),
 *       volatility: "immutable",
 *     }, ({ state, v }) => Function.sql(sql`${state} + ${v}`.as(Schema.BigInt)))
 *
 *     const total = Aggregate.make("total", {
 *       args: { v: Column.integer() },
 *       state: Column.bigint(),
 *       step: add,
 *       initial: "0",
 *     })
 *
 *     db.select({ n: total({ v: posts.views }) }).from(posts)   // bigint
 *
 * Arguments are passed in the order they are declared (Postgres takes no
 * named arguments for an aggregate). The result is the state's type, or
 * `returns` with a `final` function. A changed aggregate is recreated.
 */
import * as Option from "effect/Option";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import { Dialect, Expr, SchemaObject } from "@thomasfosterau/effect-orm";
import { Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { AnyCodec } from "@thomasfosterau/effect-orm/Column";
import type { AnyBuilder, Args, CallArgs, PgFunction, TypeOf } from "./Function.ts";
import { nullable } from "@thomasfosterau/effect-orm/Expr";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Record from "effect/Record";

export interface Options<A extends Args, S extends AnyBuilder, R extends AnyBuilder = never> {
  readonly args: A;
  /** The state's type (`STYPE`). */
  readonly state: S;
  /** The state transition function (`SFUNC`): `(state, ...args) => state`. */
  readonly step: PgFunction;
  /** The final function (`FINALFUNC`): `(state) => result`. */
  readonly final?: PgFunction;
  /** The result's type when there is a `final` function. */
  readonly returns?: R;
  /** The initial state, as its text (`INITCOND`). Left out, it starts NULL. */
  readonly initial?: string;
  /** Combines two partial states (`COMBINEFUNC`), for parallel aggregation. */
  readonly combine?: PgFunction;
  readonly parallel?: "safe" | "restricted" | "unsafe";
  readonly namespace?: string;
}

export interface AggregateDefinition {
  /** The argument types, for `DROP AGGREGATE name(...)`. */
  readonly args: string;
  readonly stype: string;
  readonly sfunc: string;
  readonly finalfunc?: string;
  readonly initcond?: string;
  readonly combinefunc?: string;
  readonly parallel?: "SAFE" | "RESTRICTED";
}

type CallTables<C> = {
  [K in keyof C]: C[K] extends Expr.Expr<any, infer L> ? L : never;
}[keyof C];

/** An aggregate: a schema object, and callable in queries. */
export type Aggregate<A extends Args, T> = SchemaObject.SchemaObject & {
  readonly name: string;
  readonly namespace?: string;
  readonly args: A;
} & (<const C extends CallArgs<A>>(
    args: C,
  ) => Expr.Windowable<Option.Option<T>, CallTables<C> | PostgresOnly>);

const fnName = (f: PgFunction) =>
  Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(f.namespace), f.name);

const codecOf = (b: AnyBuilder): AnyCodec => (b.config.notNull ? b.schema : nullable(b.schema));

export const make = <const A extends Args, S extends AnyBuilder, R extends AnyBuilder = never>(
  name: string,
  options: Options<A, S, R>,
): Aggregate<A, [R] extends [never] ? TypeOf<S> : TypeOf<R>> => {
  const result = options.returns ?? options.state;
  const call = (given: UnknownFields) => {
    const parts: Array<string | Expr.Node> = [];
    if (options.namespace !== undefined) parts.push(Expr.identifier(options.namespace), ".");
    parts.push(Expr.identifier(name), "(");
    Record.toEntries(options.args).forEach(([k, arg], i) => {
      if (i) parts.push(", ");
      const v = given[k];
      parts.push(Expr.isExpr(v) ? v.node : Expr.param(v, codecOf(arg)));
    });
    parts.push(")");
    return Expr.aggregate(Expr.raw(...parts), Expr.nullable(result.schema));
  };
  const fn = (given: UnknownFields) => call(given);
  Object.defineProperty(fn, "name", { value: name });
  // SAFETY: the aggregate is the callable with its declaration, as `Aggregate` states.
  return Object.assign(fn, {
    namespace: options.namespace,
    args: options.args,
    [SchemaObject.TypeId]: {
      kind: "aggregate",
      name,
      ...definedKeys({ namespace: options.namespace }),
      snapshot: (ctx: SchemaObject.SnapshotContext) => ({
        dependsOn: [
          ...[options.step, options.final, options.combine].flatMap((f) =>
            f ? [ctx.keyOf(f)] : [],
          ),
          ...[
            ...Record.values(options.args),
            options.state,
            ...(options.returns ? [options.returns] : []),
          ]
            .flatMap((b) => b.config.dependsOn)
            .map(ctx.keyOf),
        ],
        definition: {
          args: Record.values(options.args)
            .map((arg) => arg.config.sqlType)
            .join(", "),
          stype: options.state.config.sqlType,
          sfunc: fnName(options.step),
          ...definedKeys({
            finalfunc: options.final ? fnName(options.final) : undefined,
            initcond: options.initial,
            combinefunc: options.combine ? fnName(options.combine) : undefined,
          }),
          ...definedKeys({
            parallel:
              // SAFETY: `parallel` is one of "safe", "restricted" or "unsafe", and "unsafe" is left
              // out here.
              options.parallel && options.parallel !== "unsafe"
                ? (options.parallel.toUpperCase() as "SAFE" | "RESTRICTED")
                : undefined,
          }),
        } satisfies AggregateDefinition,
      }),
    } satisfies SchemaObject.Definition,
  }) as never;
};

const qn = (o: Snapshot.ObjectSnapshot) =>
  Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(o.namespace), o.name);

/** The migrator's renderer for `aggregate` objects. */
export const kinds = {
  aggregate: Migration.kind<AggregateDefinition>({
    create: (o) => {
      const d = o.definition;
      const options = [
        `SFUNC = ${d.sfunc}`,
        `STYPE = ${d.stype}`,
        ...(d.finalfunc ? [`FINALFUNC = ${d.finalfunc}`] : []),
        ...(d.combinefunc ? [`COMBINEFUNC = ${d.combinefunc}`] : []),
        ...(d.initcond !== undefined ? [`INITCOND = ${Dialect.postgres.literal(d.initcond)}`] : []),
        ...(d.parallel ? [`PARALLEL = ${d.parallel}`] : []),
      ];
      return [`CREATE AGGREGATE ${qn(o)}(${d.args}) (${options.join(", ")})`];
    },
    drop: (o) => [`DROP AGGREGATE IF EXISTS ${qn(o)}(${o.definition.args || "*"})`],
  }),
} satisfies globalThis.Record<string, Migration.KindRenderer>;
