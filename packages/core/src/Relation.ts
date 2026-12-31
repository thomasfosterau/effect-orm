/**
 * Relations, read off foreign keys.
 *
 * There is nothing new to declare: a column declared with `.references(...)`
 * is the relation, and you use it from either side, naming it where you
 * load it:
 *
 *     const users = Table.make("users", { id: Column.integer().primaryKey(), name: Column.text() })
 *     const posts = Table.make("posts", {
 *       id: Column.integer().primaryKey(),
 *       authorId: Column.integer().references(() => users.id),
 *       title: Column.text(),
 *     })
 *
 *     const authorOf = Relation.one(posts.authorId)                    // a post's author: Select<users>
 *     const postsOf = Relation.many(posts.authorId)                    // a user's posts: ReadonlyArray<Select<posts>>
 *     const tagsOf = Relation.through(postTags.postId, postTags.tagId) // a post's tags, over a junction table
 *
 * Fetch one row's related rows, or load them onto rows you already have.
 * Either way it is batched: one query per relation and level, however many
 * rows (through `Resolver`, so inside a transaction, under `Client.primary`
 * and in a request they read where other queries would):
 *
 *     const adasPosts = yield* Relation.fetch(db, postsOf, ada)        // ReadonlyArray<Select<posts>>
 *     const ada2 = yield* Users.findById(1).pipe(
 *       Relation.load(db, { posts: postsOf.with({ comments: Relation.many(comments.postId) }) }),
 *     )
 *     ada2.posts[0].comments  // ReadonlyArray<Select<comments>>
 *
 * Or join on them:
 *
 *     db.select().from(posts).innerJoin(users, Relation.on(posts.authorId))
 *
 * A foreign key that references its own table needs an annotation to
 * compile (`(): AnyColumn => emps.id`), which hides the referenced table's
 * type: pass it to the relation instead,
 * `Relation.one(emps.managerId, { to: emps })` /
 * `Relation.many(emps.managerId, { from: emps })`.
 */
import * as Array from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import type { MutableRow } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { QueryError } from "./Connection.ts";
import type * as Database from "./Database.ts";
import {
  type AnyExpr,
  eq,
  type Expr,
  inArray,
  make as makeExpr,
  type Node,
  type OrNullable,
  type OrderTerm,
  type Predicate,
  raw,
  scalar,
  variant,
} from "./Expr.ts";
import { keyPredicates } from "./internal/keys.ts";
import * as Json from "./Json.ts";
import * as Query from "./Query.ts";
import * as Resolver from "./Resolver.ts";
import * as Table from "./Table.ts";
import { defined } from "./internal/defined.ts";
import { isObjectOrArray, isString, isTagged } from "effect/Predicate";
import * as Record from "effect/Record";
import * as Order from "effect/Order";

export const TypeId: unique symbol = Symbol.for("effect-orm/Relation");
export type TypeId = typeof TypeId;

type Simplify<A> = { [K in keyof A]: A[K] } & {};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** How many rows a relation gives each parent row. */
export type Cardinality = "one" | "optional" | "many";

/**
 * A relation from rows of `Source` to rows of `Target`. `Row` is the shape
 * of each related row, nested relations included.
 */
export interface Relation<
  out SourceTable extends Table.AnyTable,
  out Target extends Table.AnyTable,
  out RowType,
  out Card extends Cardinality,
> {
  readonly [TypeId]: {
    readonly _Source: SourceTable;
    readonly _Target: Target;
    readonly _Row: RowType;
    readonly _Card: Card;
  };
  readonly cardinality: Card;
  /** The table of the parent rows. */
  readonly source: Table.AnyTable;
  /** The column of the parent rows the relation matches on. */
  readonly sourceKey: Table.AnyColumn;
  /** The table of the related rows. */
  readonly target: Table.AnyTable;
  /** The column of the related rows the relation matches on. */
  readonly targetKey: Table.AnyColumn;
  /** For `through`: the junction table, and its columns pointing at each side. */
  readonly junction: Option.Option<{
    readonly table: Table.AnyTable;
    readonly sourceKey: Table.AnyColumn;
    readonly targetKey: Table.AnyColumn;
  }>;
  /** The order of a parent's related rows (`many` and `through`). */
  readonly orderBy: ReadonlyArray<OrderTerm<any> | Expr<unknown, any>>;
  /** Relations to load on the related rows too. */
  readonly nested: Spec;
  /**
   * Load relations on the related rows too, one more query per relation:
   *
   *     Relation.many(posts.authorId).with({ comments: Relation.many(comments.postId) })
   */
  with<const S extends Spec>(
    spec: S,
  ): Relation<SourceTable, Target, Simplify<RowType & Loaded<S>>, Card>;
}

export type AnyRelation = Relation<any, any, any, Cardinality>;

/** Relations to load, keyed by the property each one adds to a row. */
export type Spec = { readonly [name: string]: AnyRelation };

/** What a relation adds to each parent row. */
export type Value<R> =
  R extends Relation<any, any, infer RowType, infer Card>
    ? Card extends "many"
      ? ReadonlyArray<RowType>
      : Card extends "optional"
        ? Option.Option<RowType>
        : RowType
    : never;

/** What a spec adds to each parent row. */
export type Loaded<S extends Spec> = { readonly [K in keyof S]: Value<S[K]> };

/** The table of a relation's parent rows. */
export type Source<R> = R extends Relation<infer S, any, any, any> ? S : never;

/** The column a foreign key column references, `never` for other columns. */
export type Referenced<C> =
  C extends Table.Column<any, any, any, any, any, any, infer R, any> ? R : never;

/**
 * `unknown` for a foreign key whose referenced table is known, otherwise a
 * message that shows up in the type error.
 */
type ForeignKey<C, Fn extends string, Option extends string> = [Referenced<C>] extends [never]
  ? `Relation.${Fn} needs a foreign key: a column declared with .references(() => ...).`
  : [Table.Of<Referenced<C>>] extends [never]
    ? `The table this foreign key references is not in its type (a self-reference annotated with AnyColumn?): pass it as { ${Option}: table }.`
    : unknown;

type FkColumn = Table.Column<string, any, boolean, boolean, boolean, boolean, unknown, unknown>;

type Nullable<C> = C extends { readonly _NotNull: true } ? false : true;

// ---------------------------------------------------------------------------
// Constructors
// ---------------------------------------------------------------------------

const ownerOf = (column: WeakKey, what: string): Table.AnyTable => {
  return Option.getOrElse(Table.ofColumn(column), () => {
    throw new DeclarationError({ message: `Relation: ${what} is not a column of a table` });
  });
};

const referencedBy = (column: Table.AnyColumn): Table.AnyColumn => {
  const ref = column.config.references;
  if (ref === undefined) {
    throw new DeclarationError({
      message: `Relation: "${column.table}"."${column.name}" is not a foreign key (declare it with .references(...))`,
    });
  }
  // SAFETY: `references` thunks always return a column of a table; the declaration types them
  // loosely to break the cycle.
  return ref() as Table.AnyColumn;
};

const make = (fields: {
  readonly cardinality: Cardinality;
  readonly source: Table.AnyTable;
  readonly sourceKey: Table.AnyColumn;
  readonly target: Table.AnyTable;
  readonly targetKey: Table.AnyColumn;
  readonly junction?: AnyRelation["junction"];
  readonly orderBy?: AnyRelation["orderBy"];
  readonly nested?: Spec;
}): AnyRelation => {
  const self: AnyRelation = {
    // SAFETY: the brand is a phantom type: nothing reads the value at run time.
    [TypeId]: undefined as any,
    junction: Option.none(),
    ...fields,
    orderBy: fields.orderBy ?? [],
    nested: fields.nested ?? {},
    with: (spec: Spec) => make({ ...self, nested: { ...self.nested, ...spec } }),
  };
  return self;
};

interface One {
  <C extends FkColumn>(
    foreignKey: C & NoInfer<ForeignKey<C, "one", "to">>,
  ): Relation<
    Table.Of<C>,
    Table.Of<Referenced<C>>,
    Table.Select<Table.Of<Referenced<C>>>,
    Nullable<C> extends true ? "optional" : "one"
  >;
  <C extends FkColumn, T extends Table.AnyTable>(
    foreignKey: C,
    options: { readonly to: T },
  ): Relation<Table.Of<C>, T, Table.Select<T>, Nullable<C> extends true ? "optional" : "one">;
}

/**
 * The row a foreign key points at: a post's author, from `posts.authorId`.
 * `null` when the foreign key is nullable and NULL.
 *
 *     Relation.one(posts.authorId)    // Relation<posts, users, Select<users>, "one">
 */
export const one: One = (
  foreignKey: Table.AnyColumn,
  options?: { readonly to: Table.AnyTable },
): any => {
  const targetKey = referencedBy(foreignKey);
  return make({
    cardinality: foreignKey.config.notNull ? "one" : "optional",
    source: ownerOf(foreignKey, `"${foreignKey.table}"."${foreignKey.name}"`),
    sourceKey: foreignKey,
    target: options?.to ?? ownerOf(targetKey, `the column "${foreignKey.name}" references`),
    targetKey,
  });
};

export interface ManyOptions<T extends Table.AnyTable> {
  /** The order of each parent's rows, e.g. `[desc(posts.id)]`. */
  readonly orderBy?: ReadonlyArray<OrderTerm<Table.Name<T>> | Expr<unknown, Table.Name<T>>>;
}

interface Many {
  <C extends FkColumn>(
    foreignKey: C & NoInfer<ForeignKey<C, "many", "from">>,
    options?: ManyOptions<Table.Of<C>>,
  ): Relation<Table.Of<Referenced<C>>, Table.Of<C>, Table.Select<Table.Of<C>>, "many">;
  <C extends FkColumn, S extends Table.AnyTable>(
    foreignKey: C,
    options: ManyOptions<Table.Of<C>> & { readonly from: S },
  ): Relation<S, Table.Of<C>, Table.Select<Table.Of<C>>, "many">;
}

/**
 * The rows whose foreign key points at a row: a user's posts, from
 * `posts.authorId`.
 *
 *     Relation.many(posts.authorId)                              // Relation<users, posts, Select<posts>, "many">
 *     Relation.many(posts.authorId, { orderBy: [desc(posts.id)] })
 */
export const many: Many = (
  foreignKey: Table.AnyColumn,
  options?: ManyOptions<any> & { readonly from?: Table.AnyTable },
): any => {
  const sourceKey = referencedBy(foreignKey);
  return make(
    defined<Parameters<typeof make>[0]>({
      cardinality: "many",
      source: options?.from ?? ownerOf(sourceKey, `the column "${foreignKey.name}" references`),
      sourceKey,
      target: ownerOf(foreignKey, `"${foreignKey.table}"."${foreignKey.name}"`),
      targetKey: foreignKey,
      orderBy: options?.orderBy,
    }),
  );
};

type SameTable<A, B> = [Table.Name<Table.Of<A>>] extends [Table.Name<Table.Of<B>>]
  ? unknown
  : "Relation.through needs two foreign keys of the same (junction) table.";

/**
 * Many-to-many, over a junction table with a foreign key to each side: a
 * post's tags, from `postTags.postId` and `postTags.tagId`.
 *
 *     Relation.through(postTags.postId, postTags.tagId)   // Relation<posts, tags, Select<tags>, "many">
 */
export const through = <From extends FkColumn, To extends FkColumn>(
  from: From & NoInfer<ForeignKey<From, "through", "from">>,
  to: To & NoInfer<ForeignKey<To, "through", "to"> & SameTable<From, To>>,
  options?: ManyOptions<Table.Of<Referenced<To>>>,
): Relation<
  Table.Of<Referenced<From>>,
  Table.Of<Referenced<To>>,
  Table.Select<Table.Of<Referenced<To>>>,
  "many"
> => {
  // SAFETY: `FkColumn` is a column; the cast drops the parameters `ForeignKey` checked.
  const currentFrom = from as Table.AnyColumn;
  // SAFETY: `FkColumn` is a column; the cast drops the parameters `ForeignKey` checked.
  const currentTo = to as Table.AnyColumn;
  const junction = ownerOf(currentFrom, `"${currentFrom.table}"."${currentFrom.name}"`);
  if (ownerOf(currentTo, `"${currentTo.table}"."${currentTo.name}"`) !== junction) {
    throw new DeclarationError({
      message: `Relation.through: "${currentFrom.table}"."${currentFrom.name}" and "${currentTo.table}"."${currentTo.name}" are not columns of the same table`,
    });
  }
  const sourceKey = referencedBy(currentFrom);
  const targetKey = referencedBy(currentTo);
  // SAFETY: `make` builds the runtime relation; the signature above states its precise type, which
  // `ForeignKey` and `SameTable` checked.
  return make(
    defined<Parameters<typeof make>[0]>({
      cardinality: "many",
      source: ownerOf(sourceKey, `the column "${currentFrom.name}" references`),
      sourceKey,
      target: ownerOf(targetKey, `the column "${currentTo.name}" references`),
      targetKey,
      junction: Option.some({ table: junction, sourceKey: currentFrom, targetKey: currentTo }),
      orderBy: options?.orderBy,
    }),
  ) as any;
};

// ---------------------------------------------------------------------------
// Joins
// ---------------------------------------------------------------------------

interface On {
  <C extends FkColumn>(
    foreignKey: C & NoInfer<ForeignKey<C, "on", "to">>,
  ): Expr<
    Nullable<C> extends true ? Option.Option<boolean> : boolean,
    C["table"] | (Referenced<C> extends { readonly table: infer N extends string } ? N : never)
  >;
  <S extends Table.AnyTable, T extends Table.AnyTable>(
    relation: Relation<S, T, any, "one" | "optional" | "many">,
  ): Expr<OrNullable<boolean>, Table.Name<S> | Table.Name<T>>;
}

/**
 * The join condition of a foreign key, or of a `one` / `many` relation:
 * `foreign key = referenced column`.
 *
 *     db.select().from(posts).innerJoin(users, Relation.on(posts.authorId))
 *     // ... INNER JOIN "users" ON "posts"."author_id" = "users"."id"
 */
export const on: On = (arg: Table.AnyColumn | AnyRelation): any => {
  if (isRelation(arg)) {
    if (Option.isSome(arg.junction)) {
      throw new DeclarationError({
        message: "Relation.on: a `through` relation joins two tables; join on each foreign key",
      });
    }
    // SAFETY: both keys are columns, so expressions; `eq`'s column types were checked when the
    // relation was built.
    return eq(arg.targetKey as Expr<any, string>, arg.sourceKey as Expr<any, string>);
  }
  // SAFETY: a foreign key and the column it references have the same type, checked by `references`.
  return eq(arg as Expr<any, string>, referencedBy(arg) as Expr<any, string>);
};

export const isRelation = <A>(input: A): input is A & AnyRelation =>
  isObjectOrArray(input) && TypeId in input;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

type Row = MutableRow;

/** What `load` returns for a result `A` (a row, an array of rows or an `Option` of one). */
export type With<A, S extends Spec> =
  A extends ReadonlyArray<infer R>
    ? ReadonlyArray<Simplify<R & Loaded<S>>>
    : A extends Option.Option<infer R>
      ? Option.Option<Simplify<R & Loaded<S>>>
      : Simplify<A & Loaded<S>>;

type RowOf<A> = A extends ReadonlyArray<infer R> ? R : A extends Option.Option<infer R> ? R : A;

/** Every relation's parent rows must be rows of its source table. */
type Parents<A, S extends Spec> = {
  [K in keyof S]: RowOf<A> extends Table.Select<Source<S[K]>>
    ? never
    : `"${K & string}" loads onto rows of "${Table.SqlName<Source<S[K]>>}"`;
}[keyof S];

/** Each relation's target table must be one the client can route to. */
type Targets<S extends Spec, Dbs extends Database.AnyDatabase> = [Dbs] extends [never]
  ? unknown
  : {
        [K in keyof S]: S[K] extends Relation<any, infer T, any, any>
          ? Database.Routable<T, Dbs> extends string
            ? Database.Routable<T, Dbs>
            : never
          : never;
      }[keyof S] extends infer M
    ? [M] extends [never]
      ? unknown
      : M
    : unknown;

/**
 * Resolvers per relation and client, so concurrent loads of one relation
 * (e.g. `fetch` for many rows at once) share a query. A relation defined
 * once and reused keeps its resolvers; one built inline gets fresh ones.
 */
const resolvers = new WeakMap<AnyRelation, WeakMap<object, unknown>>();
const cached = <A>(relation: AnyRelation, db: WeakKey, build: () => A): A => {
  let byDb = resolvers.get(relation);
  if (byDb === undefined) resolvers.set(relation, (byDb = new WeakMap()));
  if (!byDb.has(db)) byDb.set(db, build());
  // SAFETY: the entry for `db` was just set by `build`, whose type is `A`.
  return byDb.get(db) as A;
};

/** Load one relation onto `parents`, giving each parent's value, in order. */
const loadOne = (
  db: Resolver.Queryable<any>,
  parents: ReadonlyArray<Row>,
  relation: AnyRelation,
): Effect.Effect<ReadonlyArray<unknown>, QueryError> => {
  const keyOf = (row: Row) => keyValue(row[relation.sourceKey.key]);
  const options = { orderBy: relation.orderBy };
  let values: Effect.Effect<ReadonlyArray<unknown>, QueryError>;
  if (Option.isSome(relation.junction)) {
    values = loadThrough(db, parents, relation, relation.junction.value);
  } else if (relation.cardinality === "many") {
    const lookup = cached(relation, db, () =>
      // SAFETY: the relation's target table and key come from a foreign key the client accepted, so
      // the resolver's table checks hold.
      Resolver.grouped(db, relation.target as any, relation.targetKey as any, options),
    );
    values = Effect.forEach(
      parents,
      (row) => {
        const key = keyOf(row);
        return key === undefined ? Effect.succeed([]) : lookup.execute(key);
      },
      { concurrency: "unbounded" },
    );
  } else {
    const lookup = cached(relation, db, () =>
      // SAFETY: the relation's target table and key come from a foreign key the client accepted, so
      // the resolver's table checks hold.
      Resolver.findBy(db, relation.target as any, relation.targetKey as any),
    );
    values = Effect.forEach(
      parents,
      (row) => {
        const key = keyOf(row);
        // SAFETY: the key was read from a row of the source table, so it has the target key's type.
        return key === undefined
          ? Effect.succeedNone
          : lookup
              .executeOption(key as never)
              .pipe(
                Effect.map((option) =>
                  relation.cardinality === "optional" ? option : Option.getOrUndefined(option),
                ),
              );
      },
      { concurrency: "unbounded" },
    );
  }
  if (Array.isReadonlyArrayEmpty(Record.keys(relation.nested))) return values;
  // One more round per nested relation, over every related row at once.
  return Effect.flatMap(values, (vs) => {
    const flat: globalThis.Array<Row> = [];
    Array.forEach(vs, (value) => {
      // SAFETY: a `many` relation's value is an array of target rows, an `optional` one's an
      // `Option` of one, and a `one` relation's the row itself.
      flat.push(
        ...(globalThis.Array.isArray(value)
          ? value
          : Option.isOption(value)
            ? Option.toArray(value)
            : [value as Row]),
      );
    });
    return Effect.map(loadRows(db, flat, relation.nested), (loaded) => {
      let index = 0;
      return vs.map((value) =>
        globalThis.Array.isArray(value)
          ? value.map(() => loaded[index++])
          : Option.isOption(value)
            ? Option.map(value, () => loaded[index++])
            : loaded[index++],
      );
    });
  });
};

/** A key column's value, or `undefined` when it is NULL (`Option.none()`). */
const keyValue = (key: unknown): unknown =>
  Option.isOption(key) ? Option.getOrUndefined(key) : key;

/**
 * `through`: look every parent's links up (one batched query on the
 * junction table), then fetch every linked row in one query, in the
 * relation's order, and hand each parent its rows in that order.
 */
const loadThrough = (
  db: Resolver.Queryable<any>,
  parents: ReadonlyArray<Row>,
  relation: AnyRelation,
  other: Option.Option.Value<AnyRelation["junction"]>,
): Effect.Effect<ReadonlyArray<unknown>, QueryError> => {
  const links = cached(relation, db, () =>
    // SAFETY: the junction table and its key come from foreign keys the client accepted.
    Resolver.grouped(db, other.table as any, other.sourceKey as any),
  );
  return Effect.gen(function* () {
    const perParent = yield* Effect.forEach(
      parents,
      (row) => {
        const key = keyValue(row[relation.sourceKey.key]);
        // SAFETY: widens the empty array to the rows type `links.execute` returns.
        return key === undefined ? Effect.succeed([] as ReadonlyArray<Row>) : links.execute(key);
      },
      { concurrency: "unbounded" },
    );
    const keys = Array.dedupe(
      perParent
        .flat()
        .map((item) => keyValue(item[other.targetKey.key]))
        .filter((key) => key !== undefined),
    );
    if (Array.isReadonlyArrayEmpty(keys)) return parents.map(() => []);
    const where = (predicate: Predicate<string>) =>
      // SAFETY: the target table comes from a foreign key the client accepted.
      db
        .select()
        .from(relation.target as any)
        .where(predicate)
        .orderBy(...relation.orderBy);
    // Keys that need more than one statement (see `keyPredicates`) keep the
    // relation's order within each statement only.
    const rows = Array.flatten(
      yield* Effect.forEach(
        keyPredicates(
          // SAFETY: a table column is an expression.
          relation.targetKey as AnyExpr,
          keys,
          () =>
            // SAFETY: the keys were read from the junction, so they have the target key's type.
            where(inArray(relation.targetKey as any, [keys[0]] as any)).toSQL().params.length - 1,
        ),
        (predicate) => where(predicate).asEffect(),
        { concurrency: 1 },
      ),
    );

    const rank = MutableHashMap.empty<unknown, number>();
    rows.forEach((row, index) => MutableHashMap.set(rank, row[relation.targetKey.key], index));
    return perParent.map((ls) =>
      Array.sort(
        ls.flatMap((item) => Option.toArray(MutableHashMap.get(rank, item[other.targetKey.key]))),
        Order.Number,
      ).map((index) => rows[index]),
    );
  });
};

const loadRows = (
  db: Resolver.Queryable<any>,
  rows: ReadonlyArray<Row>,
  spec: Spec,
): Effect.Effect<ReadonlyArray<Row>, QueryError> => {
  const names = Record.keys(spec);
  if (Array.isReadonlyArrayEmpty(rows) || Array.isReadonlyArrayEmpty(names))
    return Effect.succeed(rows);
  return Effect.map(
    Effect.forEach(Record.values(spec), (relation) => loadOne(db, rows, relation), {
      concurrency: "unbounded",
    }),
    (columns) =>
      rows.map((row, index) => ({
        ...row,
        ...Record.fromEntries(
          names.map((name, count) => [name, Array.getUnsafe(columns, count)[index]] as const),
        ),
      })),
  );
};

/**
 * Load relations onto the rows an effect returns: a row, an array of rows,
 * or an `Option` of a row (what `Repository.findByIdOption` gives). Each
 * relation, and each level of `with`, is one query (two for `through`)
 * however many rows there are.
 *
 *     yield* Users.findById(1).pipe(Relation.load(db, { posts: Relation.many(posts.authorId) }))
 *     yield* db.select().from(posts).limit(20).pipe(Relation.load(db, { author: Relation.one(posts.authorId) }))
 *
 * The rows must be whole rows of each relation's source table (a
 * `select()` without a field list, or a repository's rows): the relation
 * matches on their keys.
 */
export const load =
  <Dbs extends Database.AnyDatabase, const S extends Spec>(
    db: Resolver.Queryable<Dbs>,
    spec: S & NoInfer<Targets<S, Dbs>>,
  ) =>
  <A extends object, E, R>(
    self: Effect.Effect<A, E, R> &
      NoInfer<[Parents<A, S>] extends [never] ? unknown : Parents<A, S>>,
  ): Effect.Effect<With<A, S>, E | QueryError, R> =>
    // SAFETY: `self` is the effect; the intersection only checks its rows against the spec.
    Effect.flatMap(self as Effect.Effect<A, E, R>, (value): Effect.Effect<any, QueryError> => {
      if (Option.isOption(value)) {
        // SAFETY: `Parents` checked that the effect yields rows of the relations' source tables.
        return Option.isNone(value)
          ? Effect.succeed(value)
          : Effect.map(loadRows(db, [value.value as Row], spec), (rows) => Option.some(rows[0]));
      }
      if (globalThis.Array.isArray(value)) {
        // SAFETY: `Parents` checked that the effect yields rows of the relations' source tables.
        return loadRows(db, value as ReadonlyArray<Row>, spec);
      }
      // SAFETY: `Parents` checked that the effect yields rows of the relations' source tables.
      return Effect.map(loadRows(db, [value as Row], spec), (rows) => rows[0]);
    });

interface Fetch {
  <Dbs extends Database.AnyDatabase, Rel extends AnyRelation>(
    db: Resolver.Queryable<Dbs>,
    relation: Rel & NoInfer<Targets<{ readonly r: Rel }, Dbs>>,
    parent: Table.Select<Source<Rel>>,
  ): Effect.Effect<Value<Rel>, QueryError>;
  <Dbs extends Database.AnyDatabase, Rel extends AnyRelation>(
    db: Resolver.Queryable<Dbs>,
    relation: Rel & NoInfer<Targets<{ readonly r: Rel }, Dbs>>,
    parents: ReadonlyArray<Table.Select<Source<Rel>>>,
  ): Effect.Effect<ReadonlyArray<Value<Rel>>, QueryError>;
}

/**
 * A relation's value for one parent row (or for each of several), without
 * attaching it: a user's posts, a post's author.
 *
 *     const postsOf = Relation.many(posts.authorId)
 *     const adasPosts = yield* Relation.fetch(db, postsOf, ada)   // ReadonlyArray<Post>
 *     const author = yield* Relation.fetch(db, Relation.one(posts.authorId), post)  // User
 *
 * Concurrent fetches of the same relation value share one query, so define
 * relations once and reuse them:
 *
 *     yield* Effect.forEach(users, (u) => Relation.fetch(db, postsOf, u), { concurrency: "unbounded" })
 *     // SELECT ... FROM posts WHERE author_id IN (?, ?, ...)
 */
export const fetch: Fetch = (
  db: Resolver.Queryable<any>,
  relation: AnyRelation,
  parent: Row | ReadonlyArray<Row>,
): any =>
  // SAFETY: the `Fetch` signature checks the parent is a row of the relation's source table.
  globalThis.Array.isArray(parent)
    ? loadOne(db, parent, relation)
    : Effect.map(loadOne(db, [parent as Row], relation), (values) => values[0]);

// ---------------------------------------------------------------------------
// Nested JSON in one query
// ---------------------------------------------------------------------------

/** Point column references at another table name (an alias). */
const retarget = (node: Node, from: string, to: string): Node => {
  switch (node._tag) {
    case "Column":
      return node.table === from ? { ...node, table: to } : node;
    case "Raw":
      return raw(...node.parts.map((part) => (isString(part) ? part : retarget(part, from, to))));
    case "Variant":
      return variant(
        Record.fromEntries(
          Record.toEntries(node.variants).map(([key, value]) => [key, retarget(value, from, to)]),
        ),
      );
    default:
      return node;
  }
};

const retargetExpr = <E extends AnyExpr>(expr: E, from: string, to: string): E => ({
  ...expr,
  node: retarget(expr.node, from, to),
  selectNode: expr.selectNode && retarget(expr.selectNode, from, to),
});

const isOrderTerm = (input: unknown): input is OrderTerm<any> => isTagged(input, "OrderTerm");

/** The column of `aliased` declared under `column`'s key. */
const aliasedColumn = (aliased: Table.AnyTable, column: Table.AnyColumn): AnyExpr =>
  retargetExpr(column, column.table, Table.meta(aliased).name);

const valueOf = (json: AnyExpr) => makeExpr(json.node, json.schema);

/**
 * `relation`'s value for each row of `outer` (the table, or alias, the
 * enclosing query reads the source rows from), as a correlated subquery.
 */
const jsonOf = (relation: AnyRelation, outer: string, depth: number): AnyExpr => {
  const name = `_r${depth}`;
  const target = Table.alias(relation.target, name);
  const targetName = Table.meta(relation.target).name;
  const object = Json.object({
    // SAFETY: a table's columns are expressions.
    ...(Table.getColumns(target) as globalThis.Record<string, AnyExpr>),
    ...Record.map(relation.nested, (nested): AnyExpr => jsonOf(nested, name, depth + 1)),
  });
  const sourceName = Table.meta(relation.source).name;
  // SAFETY: a table column is an expression.
  const parentKey = retargetExpr(relation.sourceKey as AnyExpr, sourceName, outer);

  // The subquery yields the JSON value itself (not the `::text` a JSON
  // field is selected as), so it nests in the enclosing JSON as JSON.
  let query: any;
  if (Option.isNone(relation.junction)) {
    const selection =
      // SAFETY: the order terms were checked against the target table when the relation was built;
      // retargeting renames only the table.
      relation.cardinality === "many"
        ? Json.agg(object, { orderBy: orderOf(relation, targetName, name) as any })
        : object;
    // SAFETY: the foreign key and the column it references have the same type, checked by
    // `references`.
    query = Query.unbound
      .select({ value: valueOf(selection) })
      .from(target)
      .where(eq(aliasedColumn(target, relation.targetKey) as any, parentKey as any));
  } else {
    const value = relation.junction.value;
    const junctionName = `_j${depth}`;
    const junction: any = Table.alias(value.table, junctionName);
    // SAFETY: the order terms were checked against the target table when the relation was built;
    // retargeting renames only the table.
    query = Query.unbound
      .select({
        value: valueOf(Json.agg(object, { orderBy: orderOf(relation, targetName, name) as any })),
      })
      .from(target)
      .innerJoin(
        junction,
        eq(
          // SAFETY: the junction's key and the column it references have the same type, checked by
          // `references`.
          aliasedColumn(junction, value.targetKey) as any,
          // SAFETY: the junction's key and the column it references have the same type, checked by
          // `references`.
          aliasedColumn(target, relation.targetKey) as any,
        ),
      )
      .where(eq(aliasedColumn(junction, value.sourceKey) as any, parentKey as any));
  }
  const node = scalar(query).node;
  const document = object.json.schema;
  return relation.cardinality === "many"
    ? Json.make(node, "jsonb", Schema.Array(document), false, false)
    : Json.make(node, "jsonb", document, relation.cardinality === "optional", false);
};

const orderOf = (relation: AnyRelation, from: string, to: string) =>
  relation.orderBy.map((term) =>
    // SAFETY: order terms and their expressions are expressions over the target table.
    isOrderTerm(term)
      ? { ...term, expr: retargetExpr(term.expr as AnyExpr, from, to) }
      : retargetExpr(term as AnyExpr, from, to),
  );

/**
 * A relation's value as an expression: nested results in the same query,
 * as a correlated subquery that builds JSON (`jsonb_agg` /
 * `json_group_array`), decoded with the related table's column schemas.
 * Nested relations (`.with(...)`) nest in the JSON.
 *
 *     db.select({
 *       ...Table.getColumns(users),
 *       posts: Relation.json(postsOf.with({ comments: Relation.many(comments.postId) })),
 *     }).from(users)
 *     // SELECT ..., (SELECT coalesce(jsonb_agg(jsonb_build_object(...) ORDER BY ...), '[]'::jsonb)
 *     //   FROM "posts" AS "_r1" WHERE "_r1"."author_id" = "users"."id")::text FROM "users"
 *
 * One query however deep, against `load`'s one query per relation and
 * level. The rows' values go through JSON on the way, so a column the
 * database cannot put in JSON (a SQLite blob) fails, and a Postgres
 * `bigint` larger than 2^53 loses precision.
 */
export const json = <R extends AnyRelation>(
  relation: R,
): Json.JsonExpr<Value<R>, Table.Name<Source<R>>, "jsonb"> =>
  // SAFETY: `jsonOf` builds the JSON of `Value<R>` from the relation's tables, as the signature
  // states.
  jsonOf(relation, Table.meta(relation.source).name, 1) as any;
