import * as Effect from "effect/Effect";
import * as MutableHashSet from "effect/MutableHashSet";
import type { MutableRow } from "../row.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  DecodeError,
  executeDecoded,
  executeRaw,
  type QueryError,
  streamRaw,
  streamsNatively,
} from "../../Connection.ts";
import { type AnyCodec, type Node, param, raw } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import type { Plan } from "./plan.ts";
import {
  compileSelect,
  planSelect,
  selectAccess,
  type SelectState,
  selectTarget,
} from "./state.ts";

export interface StreamOptions {
  /**
   * Rows per page where the driver cannot stream (SQLite) and the query is
   * read in pages. Default 1000. Ignored on Postgres.
   */
  readonly pageSize?: number;
}

export const decodeRow = (plan: Plan, sql: string) => {
  const decode = Schema.decodeUnknownEffect(plan.schema);
  return (row: MutableRow) =>
    decode(plan.prepare([row])[0]).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    );
};

export const streamSelect = (
  selectState: SelectState,
  options: StreamOptions,
): Stream.Stream<unknown, QueryError> => {
  const access = selectAccess(selectState);
  if (streamsNatively(selectState.conn.dialect)) {
    const plan = planSelect(selectState);
    const compile = compileSelect(selectState, plan);
    const decode = decodeRow(plan, compile(selectState.conn.dialect).sql);
    return streamRaw(selectState.conn, selectTarget(selectState), compile, access).pipe(
      Stream.mapEffect(decode),
    );
  }
  const pageSize = options.pageSize ?? 1000;
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new DeclarationError({
      message: `stream({ pageSize }) must be a positive integer, got ${pageSize}`,
    });
  const keys = keysetKeys(selectState);
  if (Option.isNone(keys)) {
    // No total order to seek by: read the whole result, then stream it.
    const plan = planSelect(selectState);
    return Stream.fromIterableEffect(
      executeDecoded(
        selectState.conn,
        selectTarget(selectState),
        compileSelect(selectState, plan),
        plan.prepare,
        plan.schema,
        access,
      ),
    );
  }
  return streamPages(selectState, keys.value, pageSize);
};

export interface KeysetKey {
  readonly node: Node;
  readonly direction: "ASC" | "DESC";
}

/**
 * The ordering keyset pagination seeks by: the query's ORDER BY, then the
export interface KeysetKey {
  readonly node: Node;
  readonly direction: "ASC" | "DESC";
}

/**
 * The ordering keyset pagination seeks by: the query's ORDER BY, then the
 * primary key columns it leaves out. `none` when that is not a total
 * order the seek predicate can follow (joins, grouping, nullable keys...).
 */
export const keysetKeys = (selectState: SelectState): Option.Option<ReadonlyArray<KeysetKey>> => {
  if (
    selectState.joins.length ||
    selectState.groupBy.length ||
    selectState.having.length ||
    selectState.distinct
  )
    return Option.none();
  const tableMeta = Table.meta(selectState.from);
  if (tableMeta.source) return Option.none();
  const pk = Table.primaryKeyColumns(selectState.from);
  if (Array.isReadonlyArrayEmpty(pk)) return Option.none();
  const columns = Record.values(tableMeta.columns);
  const columnOf = (node: Node) =>
    Predicate.isTagged(node, "Column") && node.table === tableMeta.name
      ? Array.findFirst(columns, (column) => column.name === node.name)
      : Option.none();
  // Every ordering term must be a non-null column of the table.
  const ordered = Option.all(
    selectState.orderBy.map((options) =>
      Option.map(
        Option.filter(
          columnOf(options.node),
          (anyColumn) =>
            anyColumn.config.notNull || anyColumn.config.primaryKey || pk.includes(anyColumn),
        ),
        (anyColumn) => ({ c: anyColumn, direction: options.direction }),
      ),
    ),
  );
  if (Option.isNone(ordered)) return Option.none();
  const keys: globalThis.Array<KeysetKey> = [];
  const seen = MutableHashSet.empty<string>();
  Array.forEach(ordered.value, ({ c: anyColumn, direction }) => {
    if (MutableHashSet.has(seen, anyColumn.name)) return;
    MutableHashSet.add(seen, anyColumn.name);
    keys.push({ node: anyColumn.node, direction });
  });
  Array.forEach(pk, (anyColumn) => {
    if (!MutableHashSet.has(seen, anyColumn.name))
      keys.push({ node: anyColumn.node, direction: "ASC" });
  });
  return Option.some(keys);
};

/** Already encoded values, read back from the driver: bound as they are. */
export const AsIs =
  // SAFETY: `Schema.Unknown` passes values through, so it is a codec of anything.
  Schema.Unknown as AnyCodec;

/** Rows after `values` in the keyset order: `(k0 > v0) OR (k0 = v0 AND k1 > v1) ...`. */
export const seekPredicate = (
  keys: ReadonlyArray<KeysetKey>,
  values: ReadonlyArray<unknown>,
): Node => {
  const terms = keys.map((key, index) => {
    const parts: globalThis.Array<string | Node> = [];
    keys
      .slice(0, index)
      .forEach((keysetKey, innerIndex) =>
        parts.push(keysetKey.node, " = ", param(values[innerIndex], AsIs), " AND "),
      );
    parts.push(key.node, key.direction === "ASC" ? " > " : " < ", param(values[index], AsIs));
    return raw("(", ...parts, ")");
  });
  return raw(...terms.flatMap((term, index) => (index === 0 ? [term] : [" OR ", term])));
};

export interface PageState {
  /** The last row's ordering keys, after the first page. */
  readonly after: Option.Option<ReadonlyArray<unknown>>;
  /** Rows left under the query's LIMIT, if it has one. */
  readonly remaining: Option.Option<number>;
}

const keyAlias = (index: number) => `k${index}`;

export const streamPages = (
  selectState: SelectState,
  keys: ReadonlyArray<KeysetKey>,
  pageSize: number,
): Stream.Stream<unknown, QueryError> => {
  const base = planSelect(selectState);
  // The selection, plus the ordering keys as they are stored, to seek from.
  const plan: Plan = {
    ...base,
    fields: [
      ...base.fields,
      ...keys.map((key, index) => ({ alias: keyAlias(index), node: key.node })),
    ],
  };
  const orderBy = keys.map((key) => ({ node: key.node, direction: key.direction }));
  const page = (state: PageState) => {
    const limit = Option.match(state.remaining, {
      onNone: () => pageSize,
      onSome: (count) => Math.min(pageSize, count),
    });
    const pageState: SelectState = Option.match(state.after, {
      onNone: () => ({ ...selectState, orderBy, limit: Option.some(limit) }),
      onSome: (after) => ({
        ...selectState,
        where: [...selectState.where, seekPredicate(keys, after)],
        orderBy,
        limit: Option.some(limit),
        offset: Option.none(),
      }),
    });
    const compile = compileSelect(pageState, plan);
    return Effect.flatMap(
      executeRaw(selectState.conn, selectTarget(selectState), compile, selectAccess(selectState)),
      ({ rows, sql }) =>
        Effect.map(plan.decode(rows, sql), (decoded) => {
          const remaining = Option.map(state.remaining, (count) => count - rows.length);
          const next: Option.Option<PageState> = Option.flatMap(Array.last(rows), (last) =>
            rows.length < limit || Option.contains(remaining, 0)
              ? Option.none()
              : Option.some({
                  after: Option.some(keys.map((_, index) => last[keyAlias(index)])),
                  remaining,
                }),
          );
          return [decoded, next] as const;
        }),
    );
  };
  if (Option.contains(selectState.limit, 0)) return Stream.empty;
  return Stream.paginate<PageState, unknown, QueryError>(
    { after: Option.none(), remaining: selectState.limit },
    page,
  );
};
