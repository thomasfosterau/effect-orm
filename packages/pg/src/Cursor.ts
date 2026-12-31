/**
 * Server-side cursors (`DECLARE` / `FETCH`) over built queries, with rows
 * decoded like the query's own.
 *
 *     db.transaction(
 *       Cursor.stream(db.select().from(events), { batchSize: 500 }).pipe(
 *         Stream.runForEach(publish),
 *       ),
 *     )
 *
 *     db.transaction(
 *       Effect.scoped(
 *         Effect.gen(function* () {
 *           const cursor = yield* Cursor.open(query, { scroll: true })
 *           const last = yield* cursor.fetch("last")
 *           const page = yield* cursor.fetch({ absolute: 10 }, 20)
 *         }),
 *       ),
 *     )
 *
 * A cursor lives in a transaction, so both run inside `db.transaction`.
 * `Cursor.stream` reads `batchSize` rows per `FETCH`, so the server holds
 * the result and the client holds one batch, on PGlite as on Postgres
 * (`.stream()` on a select reads through the driver instead). The cursor is
 * closed when the stream or scope ends.
 */
import * as Effect from "effect/Effect";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { Dialect } from "@thomasfosterau/effect-orm";
import {
  type Batchable,
  BatchStepId,
  type DecodeError,
  type EncodeError,
  toFragment,
} from "@thomasfosterau/effect-orm/Connection";
import * as Predicate from "effect/Predicate";

type Row<Q> = Q extends Batchable<ReadonlyArray<infer A>> ? A : never;

/** Where `fetch` and `move` go, from the cursor's position. */
export type Direction =
  | "next"
  | "prior"
  | "first"
  | "last"
  | "all"
  | { readonly absolute: number }
  | { readonly relative: number }
  | { readonly forward: number }
  | { readonly backward: number };

const directionSql = (direction: Direction): string => {
  if (Predicate.isString(direction)) return direction.toUpperCase();
  if ("absolute" in direction) return `ABSOLUTE ${Math.trunc(direction.absolute)}`;
  if ("relative" in direction) return `RELATIVE ${Math.trunc(direction.relative)}`;
  if ("forward" in direction) return `FORWARD ${Math.trunc(direction.forward)}`;
  return `BACKWARD ${Math.trunc(direction.backward)}`;
};

export interface Cursor<A> {
  readonly name: string;
  /** `FETCH direction`: the rows it reads, decoded. */
  readonly fetch: (
    direction?: Direction,
  ) => Effect.Effect<ReadonlyArray<A>, SqlError | DecodeError>;
  /** `MOVE direction`: reposition without reading. */
  readonly move: (direction: Direction) => Effect.Effect<void, SqlError>;
}

export interface OpenOptions {
  /** `SCROLL`: allow fetching backwards and by absolute position. */
  readonly scroll?: boolean;
}

let counter = 0;

/**
 * `DECLARE name [SCROLL] CURSOR FOR query`, closed when the scope ends.
 * Inside a transaction.
 */
export const open = <Q extends Batchable<ReadonlyArray<unknown>>>(
  query: Q,
  options: OpenOptions = {},
): Effect.Effect<Cursor<Row<Q>>, SqlError | EncodeError, SqlClient.SqlClient | Scope.Scope> =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const step = yield* query[BatchStepId]();
    const fragment = yield* toFragment(step.compiled);
    const name = `effect_orm_cursor_${++counter}`;
    const quoted = Dialect.postgres.quote(name);
    yield* Effect.acquireRelease(
      sql`${sql.literal(
        `DECLARE ${quoted} ${options.scroll ? "SCROLL" : "NO SCROLL"} CURSOR FOR `,
      )}${fragment}`,
      () => Effect.ignore(sql.unsafe(`CLOSE ${quoted}`)),
    );

    const decode = (rows: ReadonlyArray<MutableRow>, statement: string) =>
      // SAFETY: the step decodes the query's rows.
      step.decode(rows, statement) as Effect.Effect<ReadonlyArray<Row<Q>>, DecodeError>;
    return {
      name,
      fetch: (direction = "next") => {
        const statement = `FETCH ${directionSql(direction)} FROM ${quoted}`;
        return Effect.flatMap(sql.unsafe<MutableRow>(statement), (rows) => decode(rows, statement));
      },
      move: (direction) =>
        Effect.asVoid(sql.unsafe(`MOVE ${directionSql(direction)} IN ${quoted}`)),
    };
  });

/**
 * The query's rows, read `batchSize` (default 1000) at a time from a
 * cursor. Run it inside a transaction.
 */
export const stream = <Q extends Batchable<ReadonlyArray<unknown>>>(
  query: Q,
  options: { readonly batchSize?: number } = {},
): Stream.Stream<Row<Q>, SqlError | EncodeError | DecodeError, SqlClient.SqlClient> => {
  const batchSize = options.batchSize ?? 1000;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new DeclarationError({
      message: `Cursor.stream({ batchSize }) must be a positive integer, got ${batchSize}`,
    });
  }
  return Stream.unwrap(
    Effect.map(open(query), (cursor) =>
      Stream.paginate(undefined, () =>
        Effect.map(
          cursor.fetch({ forward: batchSize }),
          (rows) =>
            [rows, rows.length < batchSize ? Option.none() : Option.some(undefined)] as const,
        ),
      ),
    ),
  );
};
