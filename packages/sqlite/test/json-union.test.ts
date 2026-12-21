import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { asc, Client, Database, Json } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Table } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

// A sticker has a size only when it is a square, and may be null.
const Sticker = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("square"), size: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("label"), text: Schema.String }),
  Schema.Null,
]);
const stickers = Table.make("stickers", {
  id: Column.integer().primaryKey(),
  sticker: Column.json(Sticker),
});

describe("JSON paths through a union", () => {
  it.effect("read a field one member has, and are nullable for the rest", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("x", { stickers });
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(stickers).values([
          { id: 1, sticker: { kind: "square", size: 2 } },
          { id: 2, sticker: { kind: "label", text: "hi" } },
          { id: 3, sticker: null },
        ]);
        const rows = yield* db
          .select({ size: Json.get(stickers.sticker, "size") })
          .from(stickers)
          .orderBy(asc(stickers.id));
        expect(rows).toEqual([
          { size: Option.some(2) },
          { size: Option.none() },
          { size: Option.none() },
        ]);
      }),
    ),
  );
});
