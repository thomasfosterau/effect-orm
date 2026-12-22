/**
 * State and rendering shared by UPDATE and DELETE.
 */
import type { Connection, Keys } from "../../Connection.ts";
import type { MutableRow } from "../row.ts";
import * as Arr from "effect/Array";
import type { Compiler } from "../../Dialect.ts";
import type { Node } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import type { SqliteConflictAction } from "./insert.ts";
import { pinnedIds, writeKeys } from "./keys.ts";
import { renderTable } from "./plan.ts";
import { valueNodes, writeSources } from "./returning.ts";

export interface MutationState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly set: MutableRow;
  /** `undefined` means "every row", which must be asked for explicitly. */
  readonly where: ReadonlyArray<Node>;
  /** `UPDATE ... FROM` / `DELETE ... USING`: the other tables the statement reads. */
  readonly from?: ReadonlyArray<Table.AnyTable> | undefined;
  /** `UPDATE OR ...` (SQLite). */
  readonly or?: SqliteConflictAction | undefined;
}

export const mutationKeys = (s: MutationState): Keys => {
  const pk = Table.primaryKey(s.table);
  let ids: ReadonlyArray<unknown> | undefined;
  if (pk) {
    for (const node of s.where) {
      ids = pinnedIds(pk, node);
      if (ids) break;
    }
  }
  return writeKeys(s.table, ids);
};

export const mutationSources = (s: MutationState) =>
  Arr.dedupe([
    ...writeSources(s.table, [...s.where, ...valueNodes(s.set)]),
    ...(s.from ?? []).map(Table.qualifiedName),
  ]);

/** `FROM a, b` (or `USING a, b`) of an update (or delete), or "". */
export const renderMutationFrom = (c: Compiler, keyword: string, s: MutationState): string =>
  s.from?.length ? ` ${keyword} ${s.from.map((t) => renderTable(c, t)).join(", ")}` : "";

/**
 * Postgres puts FROM / USING tables in scope for RETURNING, so a shared name
 * (`id`) is ambiguous unless qualified; SQLite resolves RETURNING against the
 * target table alone.
 */
export const qualifyReturning = (c: Compiler, qualify: boolean): boolean =>
  qualify && c.dialect.name === "postgres";
