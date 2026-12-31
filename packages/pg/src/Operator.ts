/**
 * User-defined operators (`CREATE OPERATOR`), callable in queries.
 *
 *     const near = Function.make("near", {
 *       args: { a: Column.integer(), b: Column.integer() },
 *       returns: Column.boolean(),
 *       volatility: "immutable",
 *     }, ({ a, b }) => Function.sql(sql`abs(${a} - ${b}) <= 1`.as(Schema.Boolean)))
 *
 *     const nearOp = Operator.make("~~~", {
 *       left: Column.integer(),
 *       right: Column.integer(),
 *       returns: Column.boolean(),
 *       function: near,
 *       commutator: "~~~",
 *     })
 *
 *     db.select().from(posts).where(nearOp(posts.views, 10))   // posts.views ~~~ 10
 *
 * `left` is left out for a prefix operator. An operator in a schema is
 * written `OPERATOR(schema.~~~)`. A changed operator is recreated.
 */
import { Dialect, Expr, SchemaObject } from "@thomasfosterau/effect-orm";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import type { AnyCodec } from "@thomasfosterau/effect-orm/Column";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { AnyBuilder, PgFunction, TypeOf } from "./Function.ts";
import { nullable } from "@thomasfosterau/effect-orm/Expr";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";

export interface Options<L extends AnyBuilder, R extends AnyBuilder, Ret extends AnyBuilder> {
  /** The left operand's type; left out for a prefix operator. */
  readonly left?: L;
  readonly right: R;
  /** The function's return type. */
  readonly returns: Ret;
  /** The function implementing it, taking (left, right) or (right). */
  readonly function: PgFunction;
  readonly commutator?: string;
  readonly negator?: string;
  /** Selectivity estimators, e.g. `eqsel` / `eqjoinsel`. */
  readonly restrict?: string;
  readonly join?: string;
  readonly hashes?: boolean;
  readonly merges?: boolean;
  readonly namespace?: string;
}

export interface OperatorDefinition {
  readonly symbol: string;
  readonly left?: string;
  readonly right: string;
  readonly function: string;
  readonly commutator?: string;
  readonly negator?: string;
  readonly restrict?: string;
  readonly join?: string;
  readonly hashes?: true;
  readonly merges?: true;
}

type Operand<T> = T | Expr.Expr<T, string>;
type TablesOf<X> = X extends Expr.Expr<any, infer L> ? L : never;

/** An operator: a schema object, and callable in queries. */
export type Operator<L extends AnyBuilder, R extends AnyBuilder, T> = SchemaObject.SchemaObject & {
  readonly symbol: string;
} & ([L] extends [never]
    ? <const Y extends Operand<TypeOf<R>>>(right: Y) => Expr.Expr<T, TablesOf<Y> | PostgresOnly>
    : <const X extends Operand<TypeOf<L>>, const Y extends Operand<TypeOf<R>>>(
        left: X,
        right: Y,
      ) => Expr.Expr<T, TablesOf<X> | TablesOf<Y> | PostgresOnly>);

const symbolPattern = /^[+\-*/<>=~!@#%^&|`?]+$/;

const codecOf = (anyBuilder: AnyBuilder): AnyCodec =>
  anyBuilder.config.notNull ? anyBuilder.schema : nullable(anyBuilder.schema);

export const make = <
  L extends AnyBuilder = never,
  R extends AnyBuilder = AnyBuilder,
  Ret extends AnyBuilder = AnyBuilder,
>(
  symbol: string,
  options: Options<L, R, Ret>,
): Operator<L, R, TypeOf<Ret>> => {
  if (!symbolPattern.test(symbol))
    throw new DeclarationError({ message: `Operator ${symbol}: not an operator name` });
  const op =
    options.namespace === undefined
      ? symbol
      : `OPERATOR(${Dialect.postgres.quote(options.namespace)}.${symbol})`;
  const operand = (value: unknown, anyBuilder: AnyBuilder) =>
    Expr.isExpr(value) ? value.node : Expr.param(value, codecOf(anyBuilder));
  const result = codecOf(options.returns);
  const fn = (...values: ReadonlyArray<unknown>) =>
    options.left === undefined
      ? Expr.make(Expr.raw("(", op, " ", operand(values[0], options.right), ")"), result)
      : Expr.make(
          Expr.raw(
            "(",
            operand(values[0], options.left),
            ` ${op} `,
            operand(values[1], options.right),
            ")",
          ),
          result,
        );
  const types = `${options.left?.config.sqlType ?? "NONE"}, ${options.right.config.sqlType}`;
  // SAFETY: the operator is the callable with its declaration, as `Operator` states.
  return Object.assign(fn, {
    symbol,
    [SchemaObject.TypeId]: {
      kind: "operator",
      // Operators are told apart by their operand types.
      name: `${symbol}(${types})`,
      ...definedKeys({ namespace: options.namespace }),
      snapshot: (ctx: SchemaObject.SnapshotContext) => ({
        dependsOn: [ctx.keyOf(options.function)],
        definition: {
          symbol,
          ...definedKeys({ left: options.left ? options.left.config.sqlType : undefined }),
          right: options.right.config.sqlType,
          function: Dialect.quoteQualified(
            Dialect.postgres,
            Option.fromUndefinedOr(options.function.namespace),
            options.function.name,
          ),
          ...definedKeys({
            commutator: options.commutator ? options.commutator : undefined,
            negator: options.negator ? options.negator : undefined,
            restrict: options.restrict ? options.restrict : undefined,
            join: options.join ? options.join : undefined,
            hashes: options.hashes ? (true as const) : undefined,
            merges: options.merges ? (true as const) : undefined,
          }),
        } satisfies OperatorDefinition,
      }),
    } satisfies SchemaObject.Definition,
  }) as never;
};

const name = (objectSnapshot: Snapshot.ObjectSnapshot) => {
  // SAFETY: an operator's definition is an `OperatorDefinition`.
  const definition = objectSnapshot.definition as OperatorDefinition;
  return objectSnapshot.namespace === undefined
    ? definition.symbol
    : `${Dialect.postgres.quote(objectSnapshot.namespace)}.${definition.symbol}`;
};

/** The migrator's renderer for `operator` objects. */
export const kinds = {
  operator: Migration.kind<OperatorDefinition>({
    create: (value) => {
      const definition = value.definition;
      const options = [
        `FUNCTION = ${definition.function}`,
        ...(definition.left ? [`LEFTARG = ${definition.left}`] : []),
        `RIGHTARG = ${definition.right}`,
        ...(definition.commutator ? [`COMMUTATOR = ${definition.commutator}`] : []),
        ...(definition.negator ? [`NEGATOR = ${definition.negator}`] : []),
        ...(definition.restrict ? [`RESTRICT = ${definition.restrict}`] : []),
        ...(definition.join ? [`JOIN = ${definition.join}`] : []),
        ...(definition.hashes ? ["HASHES"] : []),
        ...(definition.merges ? ["MERGES"] : []),
      ];
      return [`CREATE OPERATOR ${name(value)} (${options.join(", ")})`];
    },
    drop: (options) => {
      const definition = options.definition;
      return [
        `DROP OPERATOR IF EXISTS ${name(options)} (${definition.left ?? "NONE"}, ${definition.right})`,
      ];
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
