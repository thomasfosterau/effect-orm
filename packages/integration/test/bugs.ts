/**
 * Known bugs the suites found. A test that hits one is marked with its id
 * and runs as an expected failure on the affected databases only, so CI
 * stays green while the bug is open, and goes red (an "unexpected pass")
 * the moment it is fixed. Then delete the entry and the markers.
 *
 * See BUGS.md for reproductions and suggested fixes.
 */
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type { Harness } from "./harness.ts";

export const bugs = {
  // None open. All of B1 to B7 in BUGS.md are fixed.
} as const satisfies globalThis.Record<string, ReadonlyArray<Harness["name"]>>;

export type BugId = keyof typeof bugs;

const lists = HashMap.fromIterable<string, ReadonlyArray<string>>(Record.toEntries(bugs));

/** The known bugs among `ids` that affect `h`. */
export const affecting = (h: Harness, ids: ReadonlyArray<BugId> = []): ReadonlyArray<BugId> =>
  ids.filter((id) => Option.exists(HashMap.get(lists, id), (names) => names.includes(h.name)));
