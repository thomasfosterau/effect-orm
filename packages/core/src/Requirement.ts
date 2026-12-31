/**
 * Requirements: features a schema object needs from the database it is
 * declared in, such as a Postgres extension. They exist only in types.
 *
 * A column's codec records what the column needs (`Requires<"postgis">`), a
 * table needs what its columns need, and an object such as
 * the pg package's `Postgis.extension` provides a feature (`Provides<"postgis">`).
 * `Database.make` fails to type check when a table needs something no
 * object of the database provides:
 *
 *     const places = Table.make("places", { at: Postgis.point(4326) })
 *
 *     Database.make("app", places)                      // error: needs extension "postgis"
 *     Database.make("app", Postgis.extension, places) // ok
 */

import { cast } from "effect/Function";

export const RequiresTypeId: unique symbol = Symbol.for("effect-orm/Requires");
export type RequiresTypeId = typeof RequiresTypeId;

export const ProvidesTypeId: unique symbol = Symbol.for("effect-orm/Provides");
export type ProvidesTypeId = typeof ProvidesTypeId;

/** Needs the features `R` (a phantom: never present at run time). */
export interface Requires<R extends string> {
  readonly [RequiresTypeId]: { readonly [K in R]: true };
}

/** Provides the features `P` (a phantom: never present at run time). */
export interface Provides<P extends string> {
  readonly [ProvidesTypeId]: { readonly [K in P]: true };
}

/** The features `A` needs (for a codec, a column or a table). */
export type Of<A> = A extends { readonly [RequiresTypeId]: infer M } ? keyof M & string : never;

/** The features `A` provides. */
export type ProvidedBy<A> = A extends { readonly [ProvidesTypeId]: infer M }
  ? keyof M & string
  : never;

/** `A`, needing `R` as well. */
export type With<A, R extends string> = [R] extends [never] ? A : A & Requires<R>;

/** Marks a value as needing `R`, for an object built at run time whose type must carry the requirement. */
export const needing =
  <const R extends string>() =>
  <A>(value: A): A & Requires<R> =>
    // SAFETY: `Requires` is a phantom, never read at run time.
    cast<A, A & Requires<R>>(value);

/** Marks a value as providing `P`, for an object built at run time whose type must carry it. */
export const providing =
  <const P extends string>() =>
  <A>(value: A): A & Provides<P> =>
    // SAFETY: `Provides` is a phantom, never read at run time.
    cast<A, A & Provides<P>>(value);
