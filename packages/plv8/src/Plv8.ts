/**
 * Implementing PL/v8 functions in their own files.
 *
 * A function is declared in the schema with the pg package's `Plv8.make`,
 * which names the file to bundle. The file default-exports the
 * implementation, typed against the declaration:
 *
 *     // functions/slugify.ts
 *     import { Plv8 } from "@thomasfosterau/effect-orm-plv8"
 *     import type { slugifySignature } from "../schema.ts" // type only: erased from the bundle
 *
 *     export default Plv8.implement<typeof slugifySignature>(({ input, max }) =>
 *       input.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, max))
 *
 * To run an Effect program instead, see `Plv8Effect`.
 *
 * This module imports nothing, so a function implemented with it bundles to
 * little more than its own code. Nothing in this package imports the ORM.
 */

// ---------------------------------------------------------------------------
// The plv8 global
// ---------------------------------------------------------------------------

/** A statement prepared with `plv8.prepare`. */
export interface PreparedPlan {
  readonly execute: (args?: ReadonlyArray<unknown>) => Array<Record<string, unknown>> | number;
  readonly cursor: (args?: ReadonlyArray<unknown>) => Cursor;
  readonly free: () => void;
}

export interface Cursor {
  readonly fetch: (
    rows?: number,
  ) => Record<string, unknown> | Array<Record<string, unknown>> | undefined;
  readonly move: (rows: number) => void;
  readonly close: () => void;
}

/** The `plv8` object PL/v8 puts in scope. */
export interface Api {
  /** Rows for a statement that returns rows, the number of rows affected otherwise. */
  readonly execute: (
    sql: string,
    args?: ReadonlyArray<unknown>,
  ) => Array<Record<string, unknown>> | number;
  readonly prepare: (sql: string, types?: ReadonlyArray<string>) => PreparedPlan;
  readonly elog: (level: number, ...message: ReadonlyArray<unknown>) => void;
  /** Runs `f` in a subtransaction: if it throws, its statements are rolled back and the error rethrown. */
  readonly subtransaction: <A>(f: () => A) => A;
  readonly find_function: (name: string) => (...args: ReadonlyArray<unknown>) => unknown;
  readonly return_next: (row: unknown) => void;
  readonly quote_literal: (value: string) => string;
  readonly quote_nullable: (value: string | null) => string;
  readonly quote_ident: (value: string) => string;
  readonly version: string;
}

/** `elog` levels. PL/v8 defines them as globals; these are their values. */
export const Level = {
  DEBUG5: 10,
  DEBUG4: 11,
  DEBUG3: 12,
  DEBUG2: 13,
  DEBUG1: 14,
  LOG: 15,
  INFO: 17,
  NOTICE: 18,
  WARNING: 19,
  ERROR: 21,
} as const;

/** The `plv8` object, or an error outside PL/v8. */
export const api = (): Api => {
  const plv8 = (globalThis as { plv8?: Api }).plv8;
  if (plv8 === undefined)
    throw new Error("effect-orm-plv8: not running inside PL/v8 (no plv8 global)");
  return plv8;
};

/** The `elog` level named `name`, from PL/v8's globals when present. */
export const level = (name: keyof typeof Level): number => {
  const value = (globalThis as Record<string, unknown>)[name];
  return typeof value === "number" ? value : Level[name];
};

// ---------------------------------------------------------------------------
// Implementations
// ---------------------------------------------------------------------------

/**
 * What the pg package's `Plv8.make`, `Plv8.trigger` and `Plv8.signature`
 * values carry in their type: the shape of the JavaScript function that
 * implements them. Present in types only.
 */
export interface Signature<I> {
  readonly "~effect-orm/plv8": { readonly implementation: I };
}

/** The JavaScript function implementing `F`, a declaration's signature. */
export type Implementation<F> = F extends Signature<infer I> ? I : never;

/** The argument an implementation of `F` gets: arguments by name, or a trigger's context. */
export type Args<F> = Implementation<F> extends (args: infer A) => any ? A : never;

/** What an implementation of `F` returns. */
export type Returns<F> = Implementation<F> extends (...args: any) => infer R ? R : never;

/**
 * An implementation of the declaration `F`, for a function file's default
 * export. The arguments and return type come from the declaration:
 *
 *     export default Plv8.implement<typeof slugifySignature>(({ input }) => input.toLowerCase())
 */
export const implement = <F>(f: Implementation<F>): Implementation<F> => f;
