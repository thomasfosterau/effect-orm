/**
 * Which port and username reach a target. `Connector.ts` needs them, and
 * `Credentials.ts`, which exports them, opens connections with it.
 */
import type { Credentials } from "../Credentials.ts";

/** Where a connection goes: the primary, any replica, or one replica by its stable token. */
export type Target = "primary" | "replica" | { readonly replica: string };

/** Direct connections to Postgres. Replicas are only reachable here. */
export const directPort = 5432;
/** PlanetScale's PgBouncer. Always the primary. */
export const pooledPort = 6432;

/**
 * The username for a target: `|replica` (any replica) or `|r-<token>`
 * (one replica) after the routing suffix.
 */
export const username = (credentials: Credentials, target: Target = "primary"): string =>
  target === "primary"
    ? credentials.username
    : `${credentials.username}|${target === "replica" ? "replica" : target.replica}`;

export interface UrlOptions {
  readonly target?: Target;
  /** Through PgBouncer (port 6432). Only for the primary. */
  readonly pooled?: boolean;
}

/** Thrown when asking for a pooled replica connection, which PlanetScale does not route. */
export class PooledReplicaError extends Error {
  constructor() {
    super(
      "PlanetScale's PgBouncer (port 6432) only reaches the primary; connect replicas directly",
    );
  }
}

/** The port for a target. */
export const port = (options: UrlOptions = {}): number => {
  const target = options.target ?? "primary";
  if (options.pooled && target !== "primary") throw new PooledReplicaError();
  return options.pooled ? pooledPort : directPort;
};
