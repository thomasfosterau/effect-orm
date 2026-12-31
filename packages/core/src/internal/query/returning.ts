/**
 * `ReturningQuery`, shared by INSERT, UPDATE, DELETE and MERGE, and how a
 * statement embeds in a function or trigger body.
 */
import * as Predicate from "effect/Predicate";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import { definedKeys } from "../defined.ts";
import type { MutableRow } from "../row.ts";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Record from "effect/Record";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import {
  type Access,
  type BatchStep,
  BatchStepId,
  type Connection,
  type EncodeError,
  executeDecoded,
  invalidate,
  type Keys,
  type Target,
  toFragment,
  type WriteError,
} from "../../Connection.ts";
import { classify } from "../../DatabaseError.ts";
import { type Compiled, Compiler, type Dialect, inlineSql } from "../../Dialect.ts";
import {
  type AnyCodec,
  type AnyExpr,
  identifier,
  isExpr,
  type Node,
  type SubqueryNode,
  subquerySources,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import { writeKeys } from "./keys.ts";
import { type Plan, planSelection, postgresOnly, preview, type SqlPreview } from "./plan.ts";
import type { Derived } from "./select.ts";
import type { Unbound } from "./selection.ts";

export const EmbedId: unique symbol = Symbol.for("effect-orm/Query/Embed");
export type EmbedId = typeof EmbedId;

/**
 * @internal A statement rendered for a function or trigger body: its SQL
 * with values inlined as literals, the fields it returns (in order, for
 * `SELECT ... INTO` and loops over its rows), and the tables it reads and
 * writes (so the function is created after them).
 */
export interface Embedded {
  readonly kind: "select" | "insert" | "update" | "delete" | "merge";
  readonly sql: (dialect: Dialect) => string;
  readonly fields: ReadonlyArray<readonly [key: string, codec: AnyCodec]>;
  readonly sources: ReadonlyArray<string>;
}

/** A query that can be embedded in a function or trigger body. */
export interface Embeddable {
  readonly [EmbedId]: () => Embedded;
}

export const isEmbeddable = (input: unknown): input is Embeddable =>
  Predicate.hasProperty(input, EmbedId);

export const embedFields = (plan: Plan): Embedded["fields"] =>
  plan.fields.map(
    (field) => [field.alias, plan.fieldSchemas[field.alias] ?? Schema.Unknown] as const,
  );

/** The table a write targets, and the tables its expressions' subqueries read. */
export const writeSources = (table: Table.AnyTable, nodes: ReadonlyArray<Node>) => {
  const acc = MutableHashSet.make(Table.qualifiedName(table));
  Array.forEach(nodes, (node) => {
    subquerySources(node, acc);
  });
  return [...acc];
};

export const valueNodes = (values: MutableRow): globalThis.Array<Node> =>
  Record.values(values).flatMap((value) => (isExpr(value) ? [value.node] : []));

/**
 * The rows a write returns. `D` is the dialects of the written table, which a
 * data-modifying CTE made from it (`.as(name)`) carries.
 */
export class ReturningQuery<
  Row,
  D extends string = never,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<ReadonlyArray<Row>, WriteError, Unbound<B>> {
  constructor(
    private readonly conn: Connection,
    private readonly table: Table.AnyTable,
    private readonly target: Target,
    private readonly renderWith: (plan: Plan) => (c: Compiler) => string,
    private readonly makePlan: (aliasFor?: (path: ReadonlyArray<string>) => string) => Plan,
    /** Static keys, or keys computed from the returned rows. */
    private readonly keys: Keys | ((rows: ReadonlyArray<unknown>) => Keys),
    private readonly access: Access,
    /** The tables the statement touches, for `Embedded.sources`. */
    private readonly sources: ReadonlyArray<string> = [],
    /**
     * Run when the statement runs, before it is rendered: `renderWith` for
     * the statement with its application-side defaults filled in.
     */
    private readonly prepare: Effect.Effect<
      (plan: Plan) => (c: Compiler) => string
    > = Effect.succeed(renderWith),
  ) {
    super();
  }
  private compileWith_(plan: Plan, render = this.renderWith) {
    return (dialect: Dialect): Compiled => {
      const compiler = new Compiler(dialect);
      return compiler.done(render(plan)(compiler));
    };
  }

  /**
   * A data-modifying common table expression (Postgres): the statement runs
   * once, in a `WITH` before the query that reads its returned rows, typed
   * like the rows `returning` gives. A select from it runs on the primary.
   *
   *     const moved = db.deleteFrom(posts).where(lt(posts.at, cutoff)).returning().as("moved")
   *     db.insert(archive).select(db.select().from(moved))
   */
  as<const A extends string>(
    this: "postgres" extends D
      ? ReturningQuery<Row, D, B>
      : { readonly "Data-modifying CTEs are Postgres only": never },
    alias: A,
  ): Derived<A, Row, never, D> {
    // SAFETY: the parameter type admits only a Postgres `ReturningQuery`; anything else is the
    // error marker.
    const self = this as ReturningQuery<Row, D, B>;
    const plan = self.makePlan((path) => path.join("."));
    const body: SubqueryNode = {
      _tag: "Subquery",
      render: (compiler) => {
        postgresOnly(compiler, "Data-modifying CTEs");
        return self.renderWith(plan)(compiler);
      },
      sources: self.sources,
    };
    const table = Table.unsafeMakeDerived(alias, plan.fieldSchemas, {
      sqlName: "",
      // Only valid in WITH: a query that reads it hoists it there.
      source: identifier(alias),
      cte: { body, recursive: false, writes: Table.qualifiedName(self.table) },
      reads: Array.dedupe([Table.qualifiedName(self.table), ...self.sources]),
    });
    // SAFETY: the table is built from this write's returning fields, named `A`, as the signature
    // states.
    return table as any;
  }

  /** @internal */
  [EmbedId](): Embedded {
    const plan = this.makePlan(namedAliases);
    return {
      // SAFETY: the write's operation is `INSERT`, `UPDATE` or `DELETE`, whose lower case
      // `Embedded["kind"]` lists.
      kind: this.target.operation.toLowerCase() as Embedded["kind"],
      sql: (dialect) => inlineSql(this.compileWith_(plan)(dialect), dialect),
      fields: embedFields(plan),
      sources: this.sources,
    };
  }
  /**
   * The first row the write returned, if any. The write itself is unchanged:
   * every row it matches is still written.
   */
  first(): Effect.Effect<Option.Option<Row>, WriteError, Unbound<B>> {
    return Effect.map(this.asEffect(), Array.head);
  }
  /**
   * The first row the write returned, failing with
   * `Cause.NoSuchElementError` when it wrote none, as a select's `one()` does.
   */
  one(): Effect.Effect<Row, WriteError | Cause.NoSuchElementError, Unbound<B>> {
    return Effect.flatMap(this.asEffect(), (rows) =>
      Array.isReadonlyArrayNonEmpty(rows)
        ? Effect.succeed(rows[0])
        : Effect.fail(new Cause.NoSuchElementError(`No row returned by: ${this.toSQL().sql}`)),
    );
  }

  asEffect(): Effect.Effect<ReadonlyArray<Row>, WriteError, never> {
    const plan = this.makePlan();
    return Effect.flatMap(this.prepare, (render) =>
      Effect.tap(
        executeDecoded(
          this.conn,
          this.target,
          this.compileWith_(plan, render),
          plan.prepare,
          plan.schema,
          this.access,
        ).pipe(classify(this.conn.dialect, [this.table])),
        (rows) =>
          invalidate(this.conn, Predicate.isFunction(this.keys) ? this.keys(rows) : this.keys),
      ),
    );
  }
  toSQL(dialect: Dialect = this.conn.dialect): SqlPreview {
    return preview(this.compileWith_(this.makePlan())(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(this.prepare, (render) =>
      toFragment(this.compileWith_(this.makePlan(namedAliases), render)(this.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<ReadonlyArray<Row>>> {
    const plan = this.makePlan();
    return Effect.map(this.prepare, (render) => ({
      conn: this.conn,
      compiled: this.compileWith_(plan, render)(this.conn.dialect),
      // SAFETY: the plan's decoder decodes the returned rows.
      decode: plan.decode as BatchStep<ReadonlyArray<Row>>["decode"],
      table: this.table,
      ...definedKeys({
        // SAFETY: the write's keys are the Reactivity keys a batch step invalidates.
        keys: this.keys as BatchStep<unknown>["keys"],
        writes: this.access._tag === "write" ? this.access.table : undefined,
      }),
    }));
  }
}

/**
 * Aliases for a statement other code reads: the selection's keys, and
 * `key.column` for a selected table.
 */
export const namedAliases = (path: ReadonlyArray<string>) => path.join(".");

export const returningPlan =
  (table: Table.AnyTable, selection?: globalThis.Record<string, AnyExpr>) =>
  (aliasFor?: (path: ReadonlyArray<string>) => string) =>
    planSelection(selection ?? Table.meta(table).columns, MutableHashSet.empty(), aliasFor);

/**
 * The keys a `RETURNING` write invalidates. When the write did not pin its
 * rows' ids (an insert with a generated key, an update by another column)
 * but returns whole rows, the returned primary keys name the rows, so
 * row-level listeners (`["users:1"]`) hear about it too.
 */
export const returningKeys =
  (table: Table.AnyTable, keys: Keys, selection?: globalThis.Record<string, AnyExpr>) =>
  (rows: ReadonlyArray<unknown>): Keys => {
    const pk = Table.primaryKey(table);
    if (!globalThis.Array.isArray(keys) || selection !== undefined || Option.isNone(pk))
      return keys;
    // SAFETY: the returned rows are rows of `table`.
    return writeKeys(table, Option.some(rows.map((row) => (row as MutableRow)[pk.value.key])));
  };
