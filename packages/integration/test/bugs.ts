/**
 * Known bugs the suites found. A test that hits one is marked with its id
 * and runs as an expected failure on the affected databases only, so CI
 * stays green while the bug is open, and goes red (an "unexpected pass")
 * the moment it is fixed. Then delete the entry and the markers.
 *
 * See BUGS.md for reproductions and suggested fixes.
 */
import type { Harness } from "./harness.ts";

export const bugs = {
  /** `Column.jsonb` hands objects to the driver; `@effect/sql-pg` cannot infer a type for them. */
  B1: ["postgres"],
  /** Comparisons and other predicates over NULL yield NULL, but decode as non-null booleans. */
  B2: ["sqlite", "pglite", "postgres"],
  /** `count`, `countDistinct` and `sum` over integers return int8 as `bigint` on `@effect/sql-pg`. */
  B3: ["postgres"],
  /** Upsert `SET` expressions render unqualified columns: ambiguous with `excluded` on Postgres. */
  B4: ["pglite", "postgres"],
  /** A trigger whose function is not declared in the database is created without it. */
  B6: ["pglite", "postgres"],
  /** A multi-row insert where only some rows give an autoIncrement key sends NULL for the others. */
  B7: ["pglite", "postgres"],
} as const satisfies Record<string, ReadonlyArray<Harness["name"]>>;

export type BugId = keyof typeof bugs;

/** The known bugs among `ids` that affect `h`. */
export const affecting = (h: Harness, ids: ReadonlyArray<BugId> = []): ReadonlyArray<BugId> =>
  ids.filter((id) => (bugs[id] as ReadonlyArray<string>).includes(h.name));
