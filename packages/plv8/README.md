# @thomasfosterau/effect-orm-plv8

Write PL/v8 functions in TypeScript, typed against their declarations, and run Effect programs inside them.

This package runs inside PL/v8. The functions are declared with `Plv8.make` / `Plv8.trigger` from `@thomasfosterau/effect-orm-pg`, which bundles each function's file into its body (see the main README). Nothing here imports the ORM, so a bundle holds only the code the function uses.

| Module       | What it is                                                                                                                                                                                                                                                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Plv8`       | `implement<typeof signature>(fn)`, typed by the declaration; the `plv8` global's API (`api()`, `Level`). It imports nothing, so a plain function bundles to about 1 KB.                                                                                                                                           |
| `Plv8Effect` | `implement<typeof signature>((args) => Effect)`, which runs the program with `Effect.runSync`; `runSync`, `subtransaction` (roll back a failed statement and go on) and `layer`. An Effect program bundles to about 220 KB, compiled once per session.                                                            |
| `Plv8Client` | An effect/sql `SqlClient` over `plv8.execute`. It runs in the caller's transaction, so `withTransaction` neither begins nor commits. A failed statement fails with the database's error classified (`UniqueViolation`...), and a program that fails rethrows the original error, so the caller sees its SQLSTATE. |
| `Plv8Logger` | Effect's logs through `plv8.elog`. Errors go out as `WARNING`, because `ERROR` would abort the call.                                                                                                                                                                                                              |

```ts
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Plv8Effect } from "@thomasfosterau/effect-orm-plv8";
import type { nextSlugSignature } from "../schema.ts";

export default Plv8Effect.implement<typeof nextSlugSignature>(({ title }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM posts WHERE slug = ${title}`;
    yield* Effect.logInfo(`${rows[0]!.n} taken`); // -> plv8.elog(INFO, ...)
    return rows[0]!.n === 0 ? title : `${title}-${rows[0]!.n + 1}`;
  }),
);
```

Limits:

- **No async.** PL/v8 has no event loop, so an asynchronous effect (`Effect.sleep`, a promise) fails the call.
- **No Node.js.** Bundles target `platform: "neutral"`, so `node:` imports fail at bundle time. The bundler injects `TextEncoder`/`TextDecoder`, which Effect needs, where PL/v8 lacks them.
- **Hosting.** PL/v8 is not available on PGlite, and Supabase dropped it on Postgres 17. AWS RDS has it. Tests run bundles in a `node:vm` sandbox with a fake `plv8`, plus a CI job on a PL/v8 server.
