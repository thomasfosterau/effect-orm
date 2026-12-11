import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { SchemaProvider, SchemaResource } from "./Schema.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("EffectOrm") {}

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/**
 * Providers for effect-orm's Alchemy resources. Add them to the stack's
 * providers next to the ones for your database:
 *
 * ```typescript
 * import * as Alchemy from "alchemy";
 * import * as Neon from "@alchemy.run/neon";
 * import * as EffectOrm from "@thomasfosterau/effect-orm-alchemy";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 * import { app } from "./src/db.ts";
 *
 * export default Alchemy.Stack(
 *   "MyStack",
 *   {
 *     providers: Layer.mergeAll(EffectOrm.providers(), Neon.providers()),
 *     state: Alchemy.localState(),
 *   },
 *   Effect.gen(function* () {
 *     const schema = yield* EffectOrm.Schema("app-schema", { database: app });
 *     const project = yield* Neon.Project("app-db");
 *     const branch = yield* Neon.Branch("app-branch", { project, migrations: schema });
 *     return { branchId: branch.branchId };
 *   }),
 * );
 * ```
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([SchemaResource])).pipe(
    Layer.provide(SchemaProvider()),
    Layer.orDie,
  );
