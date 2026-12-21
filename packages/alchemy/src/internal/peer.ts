import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An optional peer the binding needs is not installed: a defect in the deployment. */
export class PeerNotInstalled extends Schema.TaggedError<PeerNotInstalled>(
  "effect-orm-alchemy/PeerNotInstalled",
)("PeerNotInstalled", { module: Schema.String, cause: Schema.Defect() }) {}

/** Import an optional peer's module, dying with `PeerNotInstalled` when it's missing. */
export const importPeer = <A>(module: string, load: () => Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise({ try: load, catch: (cause) => new PeerNotInstalled({ module, cause }) }).pipe(
    Effect.orDie,
  );
