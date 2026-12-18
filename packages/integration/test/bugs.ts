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
  // None open. All of B1 to B7 in BUGS.md are fixed.
} as const satisfies Record<string, ReadonlyArray<Harness["name"]>>;

export type BugId = keyof typeof bugs;

const lists: Readonly<Record<string, ReadonlyArray<string>>> = bugs;

/** The known bugs among `ids` that affect `h`. */
export const affecting = (h: Harness, ids: ReadonlyArray<BugId> = []): ReadonlyArray<BugId> =>
  ids.filter((id) => lists[id]?.includes(h.name) ?? false);
