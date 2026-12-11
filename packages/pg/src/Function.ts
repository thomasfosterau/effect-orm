/**
 * Postgres functions, including trigger functions:
 *
 *     const touch = Function.trigger("touch_updated_at", `
 *       BEGIN
 *         NEW.updated_at := now();
 *         RETURN NEW;
 *       END`)
 *
 *     const slugify = Function.make("slugify", {
 *       args: "input text",
 *       returns: "text",
 *       language: "sql",
 *       volatility: "IMMUTABLE",
 *       body: "SELECT lower(regexp_replace(input, '[^a-zA-Z0-9]+', '-', 'g'))",
 *     })
 *
 * A changed body (same arguments and return type) is applied in place with
 * `CREATE OR REPLACE`, so triggers using the function stay. A changed
 * signature drops and recreates the function and everything that uses it.
 */
import { SchemaObject } from "@thomasfosterau/effect-orm";

export interface FunctionOptions {
  /** The argument list, e.g. `"a integer, b integer"`. */
  readonly args?: string;
  readonly returns: string;
  readonly language?: "plpgsql" | "sql" | (string & {});
  readonly body: string;
  readonly volatility?: "VOLATILE" | "STABLE" | "IMMUTABLE";
  /** Objects the function uses (types, tables...), so it is created after them. */
  readonly dependsOn?: ReadonlyArray<object>;
  /** The Postgres schema the function lives in, if not the default one. */
  readonly namespace?: string | undefined;
}

export interface FunctionDefinition {
  readonly args: string;
  readonly returns: string;
  readonly language: string;
  readonly body: string;
  readonly volatility: string;
}

export interface PgFunction extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly namespace?: string | undefined;
}

export const make = (name: string, options: FunctionOptions): PgFunction =>
  SchemaObject.make(
    {
      kind: "function",
      name,
      namespace: options.namespace,
      snapshot: (ctx) => ({
        dependsOn: (options.dependsOn ?? []).map(ctx.keyOf),
        definition: {
          args: options.args ?? "",
          returns: options.returns,
          language: options.language ?? "plpgsql",
          body: options.body.trim(),
          volatility: options.volatility ?? "VOLATILE",
        } satisfies FunctionDefinition,
      }),
    },
    { name, namespace: options.namespace },
  );

/** A PL/pgSQL trigger function: `RETURNS trigger`, with `NEW`, `OLD`, `TG_OP`... in scope. */
export const trigger = (
  name: string,
  body: string,
  options?: {
    readonly dependsOn?: ReadonlyArray<object>;
    readonly namespace?: string | undefined;
  },
): PgFunction => make(name, { returns: "trigger", language: "plpgsql", body, ...options });
