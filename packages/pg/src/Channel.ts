/**
 * `LISTEN` / `NOTIFY` with typed payloads.
 *
 *     const orders = Channel.json("orders", Schema.Struct({ id: Schema.Number }))
 *
 *     // A Stream of decoded payloads, listening until the stream ends.
 *     Channel.listen(orders).pipe(Stream.take(10), Stream.runForEach(handle))
 *
 *     // Sent when the transaction commits (or now, outside one).
 *     yield* Channel.notify(orders, { id: 42 })
 *
 * `notify` is `SELECT pg_notify(channel, payload)`, so it works with any
 * Postgres client and joins the current transaction. `listen` needs a
 * client that can hold a listening connection: `@effect/sql-pg`'s
 * `PgClient` or `@effect/sql-pglite`'s `PgliteClient`. A payload is text,
 * under 8000 bytes by default.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import type * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Predicate from "effect/Predicate";

/** A named channel whose payloads are `A`, sent as text. */
export interface Channel<A> {
  readonly name: string;
  readonly payload: Schema.Codec<A, string>;
}

/** A channel whose payload is encoded to text by `payload`. */
export const make = <A>(name: string, payload: Schema.Codec<A, string>): Channel<A> => ({
  name,
  payload,
});

/** A channel of plain text payloads. */
export const text = (name: string): Channel<string> => make(name, Schema.String);

/** A channel whose payloads are JSON, typed by `schema`. */
export const json = <S extends Schema.Top>(
  name: string,
  schema: S & Schema.Codec<S["Type"], S["Encoded"]>,
): Channel<S["Type"]> =>
  // SAFETY: `fromJsonString` decodes `S`'s type from its JSON text.
  make(name, Schema.fromJsonString(schema) as Schema.Codec<S["Type"], string>);

/** `listen` was given a client that cannot hold a listening connection. */
export class ListenUnsupported extends Schema.TaggedError<ListenUnsupported>(
  "effect-orm/ListenUnsupported",
)("ListenUnsupported", { channel: Schema.String }) {
  override get message() {
    return `LISTEN "${this.channel}" needs @effect/sql-pg's PgClient or @effect/sql-pglite's PgliteClient`;
  }
}

/** A payload that did not decode with its channel's schema. */
export class PayloadError extends Schema.TaggedError<PayloadError>("effect-orm/PayloadError")(
  "PayloadError",
  { channel: Schema.String, payload: Schema.String, cause: Schema.Defect() },
) {}

interface Listener {
  readonly listen: (
    channel: string,
  ) => Effect.Effect<
    Queue.Dequeue<string | { readonly payload: string }, SqlError>,
    SqlError,
    Scope.Scope
  >;
}

const hasListen = (client: unknown): client is Listener =>
  // SAFETY: `client` is an object; reading an absent `listen` is `undefined`, and the predicate
  // checks it.
  Predicate.isFunction((client as Partial<Listener>).listen);

/** Send `value` on `channel` (`pg_notify`): on commit, inside a transaction. */
export const notify = <A>(
  channel: Channel<A>,
  value: A,
): Effect.Effect<void, SqlError | Schema.SchemaError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = yield* Schema.encodeEffect(channel.payload)(value);
    yield* sql.unsafe(`SELECT pg_notify($1, $2)`, [channel.name, payload]).withoutTransform;
  });

/**
 * Listen on `channel`, and succeed once `LISTEN` has registered with the
 * payloads sent from then on, decoded. Anything sent after this succeeds is
 * delivered, however late the stream is run. The listening connection is
 * held until the scope closes; a payload that does not decode fails the
 * stream with a `PayloadError`.
 *
 *     const payloads = yield* Channel.subscribe(orders)
 *     yield* placeOrder // its notification is not missed
 *     yield* payloads.pipe(Stream.take(1), Stream.runCollect)
 */
export const subscribe = <A>(
  channel: Channel<A>,
): Effect.Effect<
  Stream.Stream<A, SqlError | PayloadError>,
  SqlError | ListenUnsupported,
  SqlClient.SqlClient | Scope.Scope
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (!hasListen(sql)) return yield* new ListenUnsupported({ channel: channel.name });
    const queue = yield* sql.listen(channel.name);

    const decode = Schema.decodeEffect(channel.payload);
    return Stream.fromQueue(queue).pipe(
      Stream.map((node) => (Predicate.isString(node) ? node : node.payload)),
      Stream.mapEffect((payload) =>
        decode(payload).pipe(
          Effect.mapError((cause) => new PayloadError({ channel: channel.name, payload, cause })),
        ),
      ),
    );
  });

/**
 * The payloads sent on `channel` from when the stream starts, decoded. The
 * stream holds a listening connection until it ends; a payload that does
 * not decode fails it with a `PayloadError`. A payload sent before `LISTEN`
 * has registered is missed: use `subscribe` to know when it has.
 */
export const listen = <A>(
  channel: Channel<A>,
): Stream.Stream<A, SqlError | ListenUnsupported | PayloadError, SqlClient.SqlClient> =>
  Stream.unwrap(subscribe(channel));
