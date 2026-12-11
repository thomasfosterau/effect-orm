// A failed statement in a subtransaction is rolled back, and the function goes on.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Plv8Effect } from "@thomasfosterau/effect-orm-plv8";
import type { claimSlugSignature } from "./schema.ts";

export default Plv8Effect.implement<typeof claimSlugSignature>(({ id, slug }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* Plv8Effect.subtransaction(
      sql`UPDATE posts SET slug = ${slug} WHERE id = ${id}`,
    ).pipe(
      Effect.as(true),
      Effect.catchTag("SqlError", (e) =>
        e.reason._tag === "UniqueViolation" ? Effect.succeed(false) : Effect.fail(e),
      ),
    );
  }),
);
