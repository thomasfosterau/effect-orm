/**
 * A fake PlanetScale API: branches and roles kept in memory, every request
 * recorded. Roles it creates are created in a local Postgres too (when one
 * is given), standing in for PlanetScale's managed login roles.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Api from "../src/Api.ts";
import * as Record from "effect/Record";

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly query: globalThis.Record<string, string>;
  readonly authorization: Option.Option<string>;
}

export interface Fake {
  readonly calls: Array<Call>;
  readonly branches: MutableHashMap.MutableHashMap<
    string,
    { id: string; name: string; polls: number }
  >;
  readonly roles: MutableHashMap.MutableHashMap<
    string,
    { id: string; name: string; inherited: ReadonlyArray<string> }
  >;
  /** Respond to a request before the fake does, e.g. to fail it. */
  override?: (call: Call) => Option.Option<readonly [number, unknown]>;
}

/** Request and response bodies, as JSON text. */
const Json = Schema.fromJsonString(Schema.Unknown);

/** The body of a branch-create request. */
const BranchBody = Schema.Struct({ name: Schema.String });

/** The body of a role-create request. */
export const RoleBody = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  inherited_roles: Schema.Array(Schema.String),
  ttl: Schema.optionalKey(Schema.Finite),
});
/** The type `RoleBody` decodes to. */
export type RoleBody = typeof RoleBody.Type;

const decode = <S extends Schema.Decoder<unknown>>(schema: S, body: unknown) =>
  Schema.decodeUnknownEffect(schema)(body).pipe(Effect.orDie);

export interface FakeOptions {
  /** How many polls a new branch stays not ready for. */
  readonly pollsUntilReady?: number;
  /** Called with each role's Postgres name when it is created. */
  readonly onRole?: (name: string) => Effect.Effect<void>;
}

export const make = (options: FakeOptions = {}) => {
  const fake: Fake = {
    calls: [],
    branches: MutableHashMap.empty(),
    roles: MutableHashMap.empty(),
  };
  let nextRole = 1;
  const handle = Effect.fnUntraced(function* (
    call: Call,
  ): Effect.fn.Return<readonly [number, unknown]> {
    const overridden = Option.flatMap(Option.fromNullishOr(fake.override), (transform) =>
      transform(call),
    );
    if (Option.isSome(overridden)) return overridden.value;
    const match = call.path.match(
      /^\/v1\/organizations\/acme\/databases\/([^/]+)\/branches(?:\/([^/]+)(?:\/roles(?:\/([^/]+))?)?)?$/,
    );
    if (!match) return [404, { code: "not_found", message: `No route ${call.path}` }];
    const [, , branch, roleId] = match;
    const isRoles = call.path.includes("/roles");
    if (!isRoles && branch === undefined && call.method === "POST") {
      const { name } = yield* decode(BranchBody, call.body);
      if (MutableHashMap.has(fake.branches, name))
        return [409, { code: "conflict", message: "Name taken" }];
      const created = { id: `b${MutableHashMap.size(fake.branches) + 1}`, name, polls: 0 };
      MutableHashMap.set(fake.branches, name, created);
      return [201, { id: created.id, name, ready: false, production: false }];
    }
    if (!isRoles && branch !== undefined) {
      const found = MutableHashMap.get(fake.branches, branch);
      if (Option.isNone(found)) return [404, { code: "not_found", message: "Not Found" }];
      if (call.method === "DELETE") {
        MutableHashMap.remove(fake.branches, branch);
        return [204, undefined];
      }
      const value = found.value;
      value.polls++;
      return [
        200,
        { id: value.id, name: value.name, ready: value.polls > (options.pollsUntilReady ?? 0) },
      ];
    }
    if (isRoles && call.method === "POST") {
      const body = yield* decode(RoleBody, call.body);
      const name = body.name ?? `pscale_api_${nextRole}`;
      const id = `r${nextRole++}`;
      if (options.onRole) yield* options.onRole(name);
      MutableHashMap.set(fake.roles, id, { id, name, inherited: body.inherited_roles });
      return [
        200,
        {
          id,
          name,
          access_host_url: "abc.horizon.psdb.cloud",
          username: `${name}.${branch}id`,
          base_username: name,
          password: `pscale_pw_${id}`,
          database_name: "postgres",
          expires_at: null,
          inherited_roles: body.inherited_roles,
        },
      ];
    }

    if (isRoles && call.method === "DELETE" && roleId !== undefined) {
      if (!MutableHashMap.has(fake.roles, roleId))
        return [404, { code: "not_found", message: "Not Found" }];
      MutableHashMap.remove(fake.roles, roleId);
      return [204, undefined];
    }
    return [405, { code: "method_not_allowed", message: call.method }];
  });

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body =
        request.body._tag === "Uint8Array"
          ? yield* Schema.decodeEffect(Json)(new TextDecoder().decode(request.body.body)).pipe(
              Effect.orDie,
            )
          : undefined;
      const call: Call = {
        method: request.method,
        path: url.pathname,
        body,
        query: Record.fromEntries(url.searchParams),
        authorization: Option.fromNullishOr(request.headers["authorization"]),
      };
      fake.calls.push(call);
      const [status, json] = yield* handle(call);

      return HttpClientResponse.fromWeb(
        request,
        new Response(
          json === undefined ? null : yield* Schema.encodeEffect(Json)(json).pipe(Effect.orDie),
          {
            status,
            headers: { "content-type": "application/json" },
          },
        ),
      );
    }),
  );

  const layer = (apiOptions: Partial<Api.ApiOptions> = {}) =>
    Api.layer({ organization: "acme", token: Redacted.make("secret"), ...apiOptions }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );

  /** `METHOD path` of every call, without the organization prefix. */
  const log = () =>
    fake.calls.map((call) => `${call.method} ${call.path.replace("/v1/organizations/acme", "")}`);

  return { fake, layer, log };
};
