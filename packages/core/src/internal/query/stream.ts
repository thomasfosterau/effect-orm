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
  s: SelectState,
  options: StreamOptions,
): Stream.Stream<unknown, QueryError> => {
  const access = selectAccess(s);
  if (streamsNatively(s.conn.dialect)) {
    const plan = planSelect(s);
    const compile = compileSelect(s, plan);
    const decode = decodeRow(plan, compile(s.conn.dialect).sql);
    return streamRaw(s.conn, selectTarget(s), compile, access).pipe(Stream.mapEffect(decode));
  }
  const pageSize = options.pageSize ?? 1000;
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new DeclarationError({
      message: `stream({ pageSize }) must be a positive integer, got ${pageSize}`,
    });
  const keys = keysetKeys(s);
  if (Option.isNone(keys)) {
    // No total order to seek by: read the whole result, then stream it.
    const plan = planSelect(s);
    return Stream.fromIterableEffect(
      executeDecoded(
        s.conn,
        selectTarget(s),
        compileSelect(s, plan),
        plan.prepare,
        plan.schema,
        access,
      ),
    );
  }
  return streamPages(s, keys.value, pageSize);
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
export const keysetKeys = (s: SelectState): Option.Option<ReadonlyArray<KeysetKey>> => {
  if (s.joins.length || s.groupBy.length || s.having.length || s.distinct) return Option.none();
  const m = Table.meta(s.from);
  if (m.source) return Option.none();
  const pk = Table.primaryKeyColumns(s.from);
  if (Array.isReadonlyArrayEmpty(pk)) return Option.none();
  const columns = Record.values(m.columns);
  const columnOf = (node: Node) =>
    Predicate.isTagged(node, "Column") && node.table === m.name
      ? Array.findFirst(columns, (c) => c.name === node.name)
      : Option.none();
  // Every ordering term must be a non-null column of the table.
  const ordered = Option.all(
    s.orderBy.map((o) =>
      Option.map(
        Option.filter(
          columnOf(o.node),
          (c) => c.config.notNull || c.config.primaryKey || pk.includes(c),
        ),
        (c) => ({ c, direction: o.direction }),
      ),
    ),
  );
  if (Option.isNone(ordered)) return Option.none();
  const keys: globalThis.Array<KeysetKey> = [];
  const seen = MutableHashSet.empty<string>();
  Array.forEach(ordered.value, ({ c, direction }) => {
    if (MutableHashSet.has(seen, c.name)) return;
    MutableHashSet.add(seen, c.name);
    keys.push({ node: c.node, direction });
  });
  Array.forEach(pk, (c) => {
    if (!MutableHashSet.has(seen, c.name)) keys.push({ node: c.node, direction: "ASC" });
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
  const terms = keys.map((key, i) => {
    const parts: globalThis.Array<string | Node> = [];
    keys.slice(0, i).forEach((k, j) => parts.push(k.node, " = ", param(values[j], AsIs), " AND "));
    parts.push(key.node, key.direction === "ASC" ? " > " : " < ", param(values[i], AsIs));
    return raw("(", ...parts, ")");
  });
  return raw(...terms.flatMap((t, i) => (i === 0 ? [t] : [" OR ", t])));
};

export interface PageState {
  /** The last row's ordering keys, after the first page. */
  readonly after: Option.Option<ReadonlyArray<unknown>>;
  /** Rows left under the query's LIMIT, if it has one. */
  readonly remaining: Option.Option<number>;
}

const keyAlias = (i: number) => `k${i}`;

export const streamPages = (
  s: SelectState,
  keys: ReadonlyArray<KeysetKey>,
  pageSize: number,
): Stream.Stream<unknown, QueryError> => {
  const base = planSelect(s);
  // The selection, plus the ordering keys as they are stored, to seek from.
  const plan: Plan = {
    ...base,
    fields: [...base.fields, ...keys.map((k, i) => ({ alias: keyAlias(i), node: k.node }))],
  };
  const orderBy = keys.map((k) => ({ node: k.node, direction: k.direction }));
  const page = (state: PageState) => {
    const limit = Option.match(state.remaining, {
      onNone: () => pageSize,
      onSome: (n) => Math.min(pageSize, n),
    });
    const pageState: SelectState = Option.match(state.after, {
      onNone: () => ({ ...s, orderBy, limit: Option.some(limit) }),
      onSome: (after) => ({
        ...s,
        where: [...s.where, seekPredicate(keys, after)],
        orderBy,
        limit: Option.some(limit),
        offset: Option.none(),
      }),
    });
    const compile = compileSelect(pageState, plan);
    return Effect.flatMap(
      executeRaw(s.conn, selectTarget(s), compile, selectAccess(s)),
      ({ rows, sql }) =>
        Effect.map(plan.decode(rows, sql), (decoded) => {
          const remaining = Option.map(state.remaining, (n) => n - rows.length);
          const next: Option.Option<PageState> = Option.flatMap(Array.last(rows), (last) =>
            rows.length < limit || Option.contains(remaining, 0)
              ? Option.none()
              : Option.some({
                  after: Option.some(keys.map((_, i) => last[keyAlias(i)])),
                  remaining,
                }),
          );
          return [decoded, next] as const;
        }),
    );
  };
  if (Option.contains(s.limit, 0)) return Stream.empty;
  return Stream.paginate<PageState, unknown, QueryError>(
    { after: Option.none(), remaining: s.limit },
    page,
  );
};
