import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Array from "effect/Array";

/**
 * Run `effect` in a transaction with configuration parameters set for that
 * transaction only (`set_config(name, value, true)`, as `SET LOCAL`). Every
 * setting goes in one statement, before `effect`.
 */
export const withLocalSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  settings: ReadonlyArray<readonly [name: string, value: string]>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Array.isReadonlyArrayEmpty(settings)
        ? effect
        : Effect.flatMap(
            sql`SELECT ${sql.join(
              ", ",
              false,
            )(settings.map(([name, value]) => sql`set_config(${name}, ${value}, true)`))}`,
            () => effect,
          ),
    ),
  );
