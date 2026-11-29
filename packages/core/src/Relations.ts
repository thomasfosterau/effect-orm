/**
 * Relations between tables, declared per owning table:
 *
 *     relations: {
 *       users: (r) => ({ posts: r.many("posts", { from: "id", to: "authorId" }) }),
 *       posts: (r) => ({ author: r.one("users", { from: "authorId", to: "id" }) })
 *     }
 *
 * `from` is a column of the owning table and `to` a column of the target.
 * Both must have the same decoded type (ignoring nullability). A `one`
 * relation whose `from` column is nullable decodes to `Row | null`.
 */
import type * as Table from "./Table.ts";

export type Tables = Record<string, Table.AnyTable>;

export interface One<out Target extends string, out Nullable extends boolean> {
  readonly _tag: "One";
  readonly target: Target;
  readonly from: string;
  readonly to: string;
  readonly _Nullable: Nullable;
}

export interface Many<out Target extends string> {
  readonly _tag: "Many";
  readonly target: Target;
  readonly from: string;
  readonly to: string;
}

export type Any = One<string, boolean> | Many<string>;

type Cols<TS extends Tables, K extends keyof TS> = Table.Columns<TS[K]>;
type ColType<TS extends Tables, K extends keyof TS, C extends keyof Cols<TS, K>> = Table.ColumnType<
  Cols<TS, K>[C]
>;

/** Keys of `Target` whose (non-null) column type is exactly `V`. */
type KeysOfType<TS extends Tables, Target extends keyof TS, V> = {
  [C in keyof Cols<TS, Target>]: [NonNullable<ColType<TS, Target, C>>] extends [V]
    ? [V] extends [NonNullable<ColType<TS, Target, C>>]
      ? C
      : never
    : never;
}[keyof Cols<TS, Target>];

export interface Builder<TS extends Tables, Owner extends keyof TS> {
  readonly one: <
    const Target extends keyof TS & string,
    const From extends keyof Cols<TS, Owner> & string,
  >(
    target: Target,
    on: {
      readonly from: From;
      readonly to: KeysOfType<TS, Target, NonNullable<ColType<TS, Owner, From>>> & string;
    },
  ) => One<Target, null extends ColType<TS, Owner, From> ? true : false>;

  readonly many: <
    const Target extends keyof TS & string,
    const From extends keyof Cols<TS, Owner> & string,
  >(
    target: Target,
    on: {
      readonly from: From;
      readonly to: KeysOfType<TS, Target, NonNullable<ColType<TS, Owner, From>>> & string;
    },
  ) => Many<Target>;
}

export type Config<TS extends Tables> = {
  readonly [K in keyof TS]?: (r: Builder<TS, K>) => Record<string, Any>;
};

/** The relations declared for table `K`. */
export type Of<Rels, K> = K extends keyof Rels
  ? Rels[K] extends (r: any) => infer R
    ? R
    : {}
  : {};

export const builder: Builder<any, any> = {
  one: (target, on) => ({ _tag: "One", target, from: on.from, to: on.to }) as any,
  many: (target, on) => ({ _tag: "Many", target, from: on.from, to: on.to }),
};
