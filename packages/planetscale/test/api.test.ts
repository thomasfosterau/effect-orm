import * as Arr from "effect/Array";
import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";
import * as Api from "../src/Api.ts";
import * as Fake from "./fake.ts";

describe("PlanetScale API", () => {
  it("sends a bearer token, or id:token for older service tokens", async () => {
    const { fake, layer } = Fake.make();
    await Effect.runPromise(Api.createBranch("app", { name: "dev" }).pipe(Effect.provide(layer())));
    await Effect.runPromise(
      Api.getBranch("app", "dev").pipe(Effect.provide(layer({ tokenId: "tok_1" }))),
    );
    expect(fake.calls.map((c) => c.authorization)).toEqual(["Bearer secret", "tok_1:secret"]);
  });

  it("creates branches with PlanetScale's field names", async () => {
    const { fake, layer } = Fake.make();
    const branch = await Effect.runPromise(
      Api.createBranch("app", {
        name: "pr-12",
        parentBranch: "main",
        clusterSize: "PS_DEV",
        majorVersion: "17",
      }).pipe(Effect.provide(layer())),
    );
    expect(branch).toMatchObject({ name: "pr-12", ready: false });
    expect(fake.calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/organizations/acme/databases/app/branches",
      body: { name: "pr-12", parent_branch: "main", cluster_size: "PS_DEV", major_version: "17" },
    });
  });

  it("fails with the status and PlanetScale's error code", async () => {
    const { layer } = Fake.make();
    const error = await Effect.runPromise(
      Effect.flip(Api.getBranch("app", "nope")).pipe(Effect.provide(layer())),
    );
    expect(error).toBeInstanceOf(Api.PlanetScaleError);
    expect(error).toMatchObject({
      status: 404,
      code: "not_found",
      message: "Not Found",
      request: "GET /organizations/acme/databases/app/branches/nope",
    });
  });

  it("waits for a branch to be ready", async () => {
    const { fake, layer } = Fake.make({ pollsUntilReady: 2 });
    const branch = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Api.createBranch("app", { name: "dev" });
        return yield* Api.waitForBranch("app", "dev", { interval: "1 millis" });
      }).pipe(Effect.provide(layer())),
    );
    expect(branch.ready).toBe(true);
    expect(fake.branches.get("dev")!.polls).toBe(3);
  });

  it("gives up waiting after the timeout", async () => {
    const { layer } = Fake.make({ pollsUntilReady: Number.POSITIVE_INFINITY });
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Api.createBranch("app", { name: "dev" });
        return yield* Effect.flip(
          Api.waitForBranch("app", "dev", { interval: "5 millis", timeout: "50 millis" }),
        );
      }).pipe(Effect.provide(layer())),
    );
    expect(error._tag).toBe("BranchNotReadyError");
  });

  it("creates roles with no built-in privileges by default, and deletes them", async () => {
    const { fake, layer } = Fake.make();
    await Effect.runPromise(
      Effect.gen(function* () {
        const role = yield* Api.createRole("app", "main", { name: "svc", ttl: 3600 });
        expect(role.username).toBe("svc.mainid");
        expect(plain(role.password)).toBe("pscale_pw_r1");
        yield* Api.deleteRole("app", "main", role.id, { successor: "postgres" });
      }).pipe(Effect.provide(layer())),
    );
    expect(Arr.getUnsafe(fake.calls, 0).body).toEqual({
      name: "svc",
      ttl: 3600,
      inherited_roles: [],
    });
    expect(fake.calls[1]).toMatchObject({
      method: "DELETE",
      path: "/v1/organizations/acme/databases/app/branches/main/roles/r1",
      query: { successor: "postgres" },
    });
    expect(fake.roles.size).toBe(0);
  });

  it("reports a response it cannot decode", async () => {
    const { fake, layer } = Fake.make();
    fake.override = () => [200, { id: 1 }];
    const error = await Effect.runPromise(
      Effect.flip(Api.getBranch("app", "dev")).pipe(Effect.provide(layer())),
    );
    expect(error.message).toMatch(/^Unexpected response/);
  });

  it("keeps the token out of errors", async () => {
    const { fake, layer } = Fake.make();
    fake.override = () => [401, { code: "unauthorized", message: "Unauthorized" }];
    const error = await Effect.runPromise(
      Effect.flip(Api.getBranch("app", "dev")).pipe(
        Effect.provide(layer({ token: Redacted.make("very-secret") })),
      ),
    );
    expect(JSON.stringify(error)).not.toContain("very-secret");
    expect(error.status).toBe(401);
  });
});
