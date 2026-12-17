/**
 * `LISTEN` / `NOTIFY` with typed payloads (`Channel`).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Channel, Column } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test } from "../harness.ts";

export const postgresChannels = (h: Harness) => {
  const orders = Table.make("orders", { id: Column.integer().primaryKey() });
  const app = Database.make("pgchannels", { orders });
  const unique = () => `orders_${Math.random().toString(36).slice(2, 10)}`;
  const Order = Schema.Struct({ id: Schema.Number, total: Schema.Number });

  // Subscribe, so LISTEN has registered, then send, then read.
  const exchange = <A, R, B, E>(
    channel: Channel.Channel<A>,
    send: Effect.Effect<unknown, never, R>,
    read: (payloads: Stream.Stream<A, SqlError | Channel.PayloadError>) => Effect.Effect<B, E>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const payloads = yield* Channel.subscribe(channel);
        yield* send;
        return yield* read(payloads);
      }),
    );

  describe("postgres listen and notify", () => {
    test(h, "typed JSON payloads, sent on commit only", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const channel = Channel.json(unique(), Order);
        const received = yield* exchange(
          channel,
          Effect.gen(function* () {
            yield* Channel.notify(channel, { id: 1, total: 10 });
            // Rolled back: never sent.
            yield* db
              .transaction(
                Effect.andThen(Channel.notify(channel, { id: 2, total: 20 }), Effect.fail("undo")),
              )
              .pipe(Effect.ignore);
            yield* db.transaction(Channel.notify(channel, { id: 3, total: 30 }));
          }).pipe(Effect.orDie),
          (payloads) => payloads.pipe(Stream.take(2), Stream.runCollect),
        );
        expect(Array.from(received)).toEqual([
          { id: 1, total: 10 },
          { id: 3, total: 30 },
        ]);
      }),
    );

    test(h, "a payload that does not decode fails the stream", () =>
      Effect.gen(function* () {
        yield* setup(h, app);
        const name = unique();
        const error = yield* exchange(
          Channel.json(name, Order),
          Channel.notify(Channel.text(name), "not json").pipe(Effect.orDie),
          (payloads) => payloads.pipe(Stream.runDrain, Effect.flip),
        );
        expect(error._tag).toBe("PayloadError");
      }),
    );
  });
};
