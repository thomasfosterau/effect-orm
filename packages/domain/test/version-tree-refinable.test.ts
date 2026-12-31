import { PgliteClient } from "@effect/sql-pglite";
import * as Predicate from "effect/Predicate";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, eq } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import { VersionChain, VersionTree } from "../src/index.ts";

// `entity` is a leaf with a leaf below it; a refinable `entity` lets a node
// move from one to the other by updating its identity row's `type`.
const tree = VersionTree.define({
  entity: { leaf: { label: Column.text() } },
  person: { parent: "entity", leaf: { born: Column.integer().nullable() } },
});
const declare = (refinable: boolean) => {
  const tables = VersionTree.tables(tree, { levels: { entity: { refinable } } });
  return { tables, app: Database.make("refine", VersionTree.group(tables)) };
};

const refine = (refinable: boolean) => {
  const { tables, app } = declare(refinable);
  class Db extends Client.Service<Db>()("test/RefineDb", [app]) {}
  const chain = VersionChain.make({ tree, tables, client: Db });
  return Effect.gen(function* () {
    yield* Migrator.apply(app);
    const db = yield* Db;
    const { id } = yield* chain.entity.create({ state: { label: "Ada" }, actor: Option.none() });
    const { identity } = tables.root;
    yield* db.update(identity).set({ type: "person" }).where(eq(identity.id, id));
    return yield* db
      .select({ type: tables.levels.entity.stable.type })
      .from(tables.levels.entity.stable);
  }).pipe(
    Effect.provide(Db.layerFromEnv.pipe(Layer.provideMerge(PgliteClient.layer()))),
    Effect.result,
  );
};

describe("VersionTree refinable levels", () => {
  it.effect("cascades a node's new type down its levels", () =>
    Effect.gen(function* () {
      const result = yield* refine(true);
      expect(Predicate.isTagged(result, "Success") && result.success).toEqual([{ type: "person" }]);
    }),
  );

  it.effect("refuses the move when no level on the path is refinable", () =>
    Effect.gen(function* () {
      const result = yield* refine(false);
      expect(result._tag).toBe("Failure");
    }),
  );
});
