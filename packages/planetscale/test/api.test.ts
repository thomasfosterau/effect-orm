import * as Schema from "effect/Schema";
import * as Array from "effect/Array";
import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Api from "../src/Api.ts";
import * as Fake from "./fake.ts";

describe("PlanetScale API", () => {
  it.live("sends a bearer token, or id:token for older service tokens", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make();
      yield* Api.createBranch("app", { name: "dev" }).pipe(Effect.provide(layer()));
      yield* Api.getBranch("app", "dev").pipe(Effect.provide(layer({ tokenId: "tok_1" })));
      expect(fake.calls.map((call) => call.authorization)).toEqual([
        Option.some("Bearer secret"),
        Option.some("tok_1:secret"),
      ]);
    }),
  );

  it.live("creates branches with PlanetScale's field names", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make();
      const branch = yield* Api.createBranch("app", {
        name: "pr-12",
        parentBranch: "main",
        clusterSize: "PS_DEV",
        majorVersion: "17",
      }).pipe(Effect.provide(layer()));
      expect(branch).toMatchObject({ name: "pr-12", ready: false });
      expect(fake.calls[0]).toMatchObject({
        method: "POST",
        path: "/v1/organizations/acme/databases/app/branches",
        body: { name: "pr-12", parent_branch: "main", cluster_size: "PS_DEV", major_version: "17" },
      });
    }),
  );

  it.live("fails with the status and PlanetScale's error code", () =>
    Effect.gen(function* () {
      const { layer } = Fake.make();
      const error = yield* Effect.flip(Api.getBranch("app", "nope")).pipe(Effect.provide(layer()));
      expect(error).toBeInstanceOf(Api.PlanetScaleError);
      expect(error).toMatchObject({
        status: Option.some(404),
        code: Option.some("not_found"),
        message: "Not Found",
        request: "GET /organizations/acme/databases/app/branches/nope",
      });
    }),
  );

  it.live("waits for a branch to be ready", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make({ pollsUntilReady: 2 });
      const branch = yield* Effect.gen(function* () {
        yield* Api.createBranch("app", { name: "dev" });
        return yield* Api.waitForBranch("app", "dev", { interval: "1 millis" });
      }).pipe(Effect.provide(layer()));
      expect(branch.ready).toBe(true);
      expect(Option.map(MutableHashMap.get(fake.branches, "dev"), (other) => other.polls)).toEqual(
        Option.some(3),
      );
    }),
  );

  it.live("gives up waiting after the timeout", () =>
    Effect.gen(function* () {
      const { layer } = Fake.make({ pollsUntilReady: Number.POSITIVE_INFINITY });
      const error = yield* Effect.gen(function* () {
        yield* Api.createBranch("app", { name: "dev" });
        return yield* Effect.flip(
          Api.waitForBranch("app", "dev", { interval: "5 millis", timeout: "50 millis" }),
        );
      }).pipe(Effect.provide(layer()));
      expect(error._tag).toBe("BranchNotReadyError");
    }),
  );

  it.live("creates roles with no built-in privileges by default, and deletes them", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make();
      yield* Effect.gen(function* () {
        const role = yield* Api.createRole("app", "main", { name: "svc", ttl: 3600 });
        expect(role.username).toBe("svc.mainid");
        expect(plain(role.password)).toBe("pscale_pw_r1");
        yield* Api.deleteRole("app", "main", role.id, { successor: "postgres" });
      }).pipe(Effect.provide(layer()));
      expect(Array.getUnsafe(fake.calls, 0).body).toEqual({
        name: "svc",
        ttl: 3600,
        inherited_roles: [],
      });
      expect(fake.calls[1]).toMatchObject({
        method: "DELETE",
        path: "/v1/organizations/acme/databases/app/branches/main/roles/r1",
        query: { successor: "postgres" },
      });
      expect(MutableHashMap.size(fake.roles)).toBe(0);
    }),
  );

  it.live("reports a response it cannot decode", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make();
      fake.override = () => Option.some([200, { id: 1 }] as const);
      const error = yield* Effect.flip(Api.getBranch("app", "dev")).pipe(Effect.provide(layer()));
      expect(error.message).toMatch(/^Unexpected response/);
    }),
  );

  it.live("keeps the token out of errors", () =>
    Effect.gen(function* () {
      const { fake, layer } = Fake.make();
      fake.override = () =>
        Option.some([401, { code: "unauthorized", message: "Unauthorized" }] as const);
      const error = yield* Effect.flip(Api.getBranch("app", "dev")).pipe(
        Effect.provide(layer({ token: Redacted.make("very-secret") })),
      );
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(error);
      expect(json).not.toContain("very-secret");
      expect(error.status).toEqual(Option.some(401));
    }),
  );
});
