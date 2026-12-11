import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * Run `effect` in a transaction with configuration parameters set for that
 * transaction only (`set_config(name, value, true)`, as `SET LOCAL`).
 */
export const withLocalSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  settings: ReadonlyArray<readonly [name: string, value: string]>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.flatMap(
        Effect.forEach(
          settings,
          ([name, value]) => sql`SELECT set_config(${name}, ${value}, true)`,
          {
            discard: true,
          },
        ),
        () => effect,
      ),
    ),
  );
