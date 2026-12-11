/**
 * Implementing a PL/v8 function with an Effect program: statements run
 * through `plv8.execute` (the SqlClient), and logs go to `plv8.elog`.
 *
 *     // functions/next-slug.ts
 *     import { Plv8Effect } from "@thomasfosterau/effect-orm-plv8"
 *     import type { nextSlugSignature } from "../schema.ts"
 *
 *     export default Plv8Effect.implement<typeof nextSlugSignature>(({ title }) =>
 *       Effect.gen(function* () {
 *         const sql = yield* SqlClient.SqlClient
 *         const rows = yield* sql`SELECT count(*)::int AS n FROM posts WHERE slug = ${title}`
 *         return rows[0].n === 0 ? title : `${title}-${rows[0].n + 1}`
 *       }))
 *
 * PL/v8 has no event loop: programs run with `Effect.runSync`, so an
 * asynchronous effect (a sleep, a promise) fails the call.
 */
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { api, type Args, type Implementation, type Returns } from "./Plv8.ts";
import * as Plv8Client from "./Plv8Client.ts";
import * as Plv8Logger from "./Plv8Logger.ts";

/** The services an Effect implementation can use. */
export type Services = SqlClient.SqlClient;

/** The default services: the SqlClient over `plv8.execute`, and logs to `plv8.elog`. */
export const layer: Layer.Layer<Services> = /* @__PURE__ */ Layer.mergeAll(
  Plv8Client.layer,
  Plv8Logger.layer,
);

let services: Context.Context<Services> | undefined;

/**
 * The services, built once. PL/v8 compiles a function once per session, so
 * they live as long as the session.
 */
const context = (): Context.Context<Services> =>
  (services ??= Effect.runSync(Layer.buildWithScope(layer, Scope.makeUnsafe())));

/**
 * What a failed program throws: the database's own error for a failed
 * statement (so its SQLSTATE reaches the caller), otherwise an `Error`.
 */
const toThrowable = (cause: Cause.Cause<unknown>): unknown => {
  const error = Cause.squash(cause);
  if (SqlError.isSqlError(error))
    return (error.reason as { readonly cause?: unknown }).cause ?? error;
  return error instanceof Error ? error : new Error(Cause.pretty(cause));
};

/**
 * Runs a program to its end, synchronously, with the default services.
 * A failure is thrown, which PL/v8 raises as an `ERROR`.
 */
export const runSync = <A, E>(effect: Effect.Effect<A, E, Services>): A => {
  const exit = Effect.runSyncExitWith(context())(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw toThrowable(exit.cause);
};

/**
 * An implementation of the declaration `F` that runs an Effect program.
 * The program can use `Services`; provide anything else inside it.
 */
export const implement = <F>(
  f: (args: Args<F>) => Effect.Effect<Returns<F>, unknown, Services>,
): Implementation<F> =>
  ((args: Args<F>) => runSync(Effect.suspend(() => f(args)))) as Implementation<F>;

/**
 * Thrown inside `plv8.subtransaction` to roll it back. An `Error`: PL/v8
 * crashes the backend (signal 11) when the callback throws a symbol.
 */
const makeRollback = () => new Error("effect-orm-plv8: subtransaction rolled back");

/**
 * Runs `effect` in a subtransaction (`plv8.subtransaction`): when it fails,
 * its statements are rolled back and the failure is returned, so the
 * function can go on. Without one, a failed statement aborts the whole call.
 */
export const subtransaction = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.context<R>(), (ctx) =>
    Effect.suspend(() => {
      let exit: Exit.Exit<A, E> | undefined;
      try {
        api().subtransaction(() => {
          exit = Effect.runSyncExitWith(ctx)(effect);
          if (Exit.isFailure(exit)) throw makeRollback();
        });
      } catch (error) {
        // PL/v8 may rethrow its own error rather than ours: what decides is
        // whether the effect failed.
        if (exit === undefined || Exit.isSuccess(exit)) return Effect.die(error);
      }
      return exit!;
    }),
  );
