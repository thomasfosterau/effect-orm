/**
 * Fresh PGlite databases for tests, cloned from a booted template.
 *
 * Booting PGlite's WASM Postgres takes over a second; cloning a booted,
 * untouched instance takes a fraction of that. Each test file boots one
 * template per set of extensions, and every `layer()` gets its own clone,
 * so tests stay as isolated as with `PgliteClient.layer()`.
 */
import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import { PgliteClient } from "@effect/sql-pglite";
import { PGlite, type Extensions } from "@electric-sql/pglite";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

/** A test database could not be started or stopped. */
class PgliteError extends Schema.TaggedError<PgliteError>("pg/test/PgliteError")("PgliteError", {
  message: Schema.String,
}) {}

const templates = MutableHashMap.empty<string, Promise<PGlite>>();

const template = (extensions: Extensions) => {
  const key = Array.sort(Record.keys(extensions), Order.String).join(",");
  return Option.getOrElse(MutableHashMap.get(templates, key), () => {
    const instance = PGlite.create({ extensions });
    MutableHashMap.set(templates, key, instance);
    return instance;
  });
};

/** Like `PgliteClient.layer({ extensions })`, from a clone of a template. */
export const layer = (options: { readonly extensions?: Extensions } = {}) =>
  PgliteClient.layerFrom(
    Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => (await template(options.extensions ?? {})).clone(),
        catch: (cause) => new PgliteError({ message: `PGlite failed to start: ${String(cause)}` }),
      }),
      (instance) =>
        Effect.tryPromise({
          try: () => instance.close(),
          catch: (cause) =>
            new PgliteError({ message: `PGlite failed to close: ${String(cause)}` }),
        }).pipe(Effect.ignore),
    ).pipe(
      Effect.orDie,
      Effect.flatMap((liveClient) => PgliteClient.fromClient({ liveClient })),
    ),
  );
