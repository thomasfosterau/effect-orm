import { Database, Dialect, Snapshot } from "@thomasfosterau/effect-orm";
import * as Output from "alchemy/Output";
import * as State from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { loadDatabase, schemaProps } from "../src/Schema.ts";
import * as fixtures from "./fixtures/databases.ts";

// Module paths are relative to the working directory, as in `Drizzle.Schema`.
const fixture = (file: string) =>
  Path.Path.useSync((path) =>
    path.relative(process.cwd(), path.join(import.meta.dirname, "fixtures", file)),
  ).pipe(Effect.provide(Path.layer));

const evaluate = <A>(value: Output.Output<A, never> | A) =>
  Output.evaluate(value, {}).pipe(Effect.provide(State.inMemoryState()));

const message = (source: Parameters<typeof loadDatabase>[0]) =>
  loadDatabase(source).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("loadDatabase", () => {
  it.live("loads a named export of a module path", () =>
    Effect.gen(function* () {
      const db = yield* loadDatabase({
        module: yield* fixture("databases.ts"),
        export: "analytics",
      });
      expect(db.name).toBe("analytics");
    }),
  );

  it.live("picks a module's only Database export when none is named", () =>
    Effect.gen(function* () {
      const db = yield* loadDatabase({ module: yield* fixture("single.ts") });
      expect(Database.isDatabase(db) && db.name).toBe("app");
    }),
  );

  it.live("loads from a thunk", () =>
    Effect.gen(function* () {
      const db = yield* loadDatabase(() =>
        import("./fixtures/databases.ts").then((match) => match.app),
      );
      expect(db).toBe(fixtures.app);
    }),
  );

  it.live("names the problem when the export is ambiguous, missing or not a Database", () =>
    Effect.gen(function* () {
      expect(yield* message({ module: yield* fixture("databases.ts") })).toMatch(
        /exports 2 databases \(app, analytics\)/,
      );
      expect(
        yield* message({ module: yield* fixture("databases.ts"), export: "notADatabase" }),
      ).toMatch(/is not a Database/);
      expect(yield* message({ module: yield* fixture("missing.ts") })).toMatch(/could not load/);
      // @ts-expect-error a thunk that returns something else: the loader checks at run time.
      expect(yield* message(() => ({}))).toMatch(/did not return a Database/);
    }),
  );
});

describe("EffectOrm.Schema with a deferred database", () => {
  it.effect("does not load the database until the plan resolves its props", () =>
    Effect.gen(function* () {
      let loads = 0;
      const props = schemaProps({
        database: () => {
          loads++;
          return fixtures.app;
        },
        out: "./migrations",
      });
      expect(loads).toBe(0);
      expect(Output.isOutput(props.database)).toBe(true);
      expect(Output.isOutput(props.snapshot)).toBe(true);

      expect(yield* evaluate(props.database)).toBe("app");
      expect(yield* evaluate(props.snapshot)).toEqual(
        Snapshot.fromDatabase(fixtures.app, Dialect.postgres),
      );
      // Both props share one load.
      expect(loads).toBe(1);
      expect(props.out).toBe("./migrations");
    }),
  );

  it.effect("resolves to the same props as the database itself", () =>
    Effect.gen(function* () {
      const eager = schemaProps({ database: fixtures.app, dialect: "sqlite" });
      const deferred = schemaProps({
        database: { module: yield* fixture("databases.ts"), export: "app" },
        dialect: "sqlite",
      });
      expect(yield* evaluate(deferred.database)).toBe(eager.database);
      expect(yield* evaluate(deferred.snapshot)).toEqual(eager.snapshot);
    }),
  );
});
