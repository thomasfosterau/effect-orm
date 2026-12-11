import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Plv8Effect } from "@thomasfosterau/effect-orm-plv8";
import type { nextSlugSignature } from "./schema.ts";

export default Plv8Effect.implement<typeof nextSlugSignature>(({ title }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const rows = yield* sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM posts WHERE slug = ${base} OR slug LIKE ${base + "-%"}`;
    const n = rows[0]?.n ?? 0;
    yield* Effect.logInfo(`${n} taken`);
    return n === 0 ? base : `${base}-${n + 1}`;
  }),
);
