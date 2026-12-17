import * as Effect from "effect/Effect";
import { Client } from "@thomasfosterau/effect-orm";
import { Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";
import { app } from "./schema.ts";

export type Db = Client.Client<typeof app>;

const TestSql = layer({ filename: ":memory:" });

/** A fresh in-memory database, migrated to `app`, with a client for it. */
export const run = <A, E>(f: (db: Db) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* Migrator.apply(app);
    const db = yield* Client.make(app);
    return yield* f(db);
  }).pipe(Effect.provide(TestSql));

export const runExit = <A, E>(f: (db: Db) => Effect.Effect<A, E>) => Effect.exit(run(f));
