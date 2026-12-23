/**
 * Row-level security: policies on a table, with typed conditions.
 *
 *     const posts = Table.rowLevelSecurity(Table.make("posts", { ... }))
 *     const author = Role.make("author")
 *
 *     const ownPosts = Policy.make("own_posts", posts, {
 *       for: "all",
 *       to: [author],
 *       using: (t) => eq(t.ownerId, Postgres.currentSetting("app.user_id")),
 *       withCheck: (t) => eq(t.ownerId, Postgres.currentSetting("app.user_id")),
 *     })
 *
 *     const app = Database.make("app", { posts, author, ownPosts })
 *
 * `using` and `withCheck` are expressions over the table's own columns (and
 * subqueries), so a condition that names another table's column is a type
 * error. Policies only apply once the table has row-level security on, so
 * `make` throws for a table not wrapped in `Table.rowLevelSecurity`. That
 * holds the table's owner to them too, unless `{ force: false }`.
 *
 * Set what a condition reads (`Postgres.currentSetting`) for one transaction
 * with `Postgres.withSettings`, never for the session: a pooled connection
 * keeps a session setting for the next request that borrows it.
 *
 * The migrator creates a policy after its table and roles, and changes its
 * roles and conditions in place (`ALTER POLICY`); changing `for` or `as`
 * drops and recreates it.
 */
import { Dialect, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import { Migration } from "@thomasfosterau/effect-orm";
import { Compiler } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type { Role } from "./Role.ts";
import { type OrNullable } from "@thomasfosterau/effect-orm/Expr";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as HashSet from "effect/HashSet";
import * as Array from "effect/Array";

/** The commands a policy applies to. */
export type Command = "all" | "select" | "insert" | "update" | "delete";

/** A role a policy applies to: a declared role, or one by name (`"public"`, `"current_user"`...). */
export type Grantee =
  | Role
  | "public"
  | "current_user"
  | "current_role"
  | "session_user"
  | (string & {});

type Condition<T extends Table.AnyTable> =
  | Expr<OrNullable<boolean>, Table.Scope<T>>
  | ((table: T) => Expr<OrNullable<boolean>, Table.Scope<T>>);

export interface Options<T extends Table.AnyTable> {
  /**
   * `permissive` (the default): a row passes if any permissive policy lets
   * it. `restrictive`: every restrictive policy must also let it.
   */
  readonly as?: "permissive" | "restrictive";
  /** The command it applies to. Defaults to `"all"`. */
  readonly for?: Command;
  /** The roles it applies to. Defaults to every role (`PUBLIC`). */
  readonly to?: ReadonlyArray<Grantee>;
  /** Which existing rows are visible (and can be updated or deleted). */
  readonly using?: Condition<T>;
  /** Which new rows (inserted, or updated to) are allowed. */
  readonly withCheck?: Condition<T>;
}

export interface PolicyDefinition {
  readonly policy: string;
  readonly table: string;
  readonly tableNamespace?: string;
  readonly as: "PERMISSIVE" | "RESTRICTIVE";
  readonly for: "ALL" | "SELECT" | "INSERT" | "UPDATE" | "DELETE";
  readonly to: ReadonlyArray<string>;
  readonly using?: string;
  readonly withCheck?: string;
}

export interface Policy<T extends Table.AnyTable = Table.AnyTable>
  extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly table: T;
}

const keywords = HashSet.fromIterable(["public", "current_user", "current_role", "session_user"]);

const roleSql = (g: Grantee): string =>
  !Predicate.isString(g)
    ? Dialect.postgres.quote(g.name)
    : HashSet.has(keywords, g.toLowerCase())
      ? g.toUpperCase()
      : Dialect.postgres.quote(g);

export const make = <T extends Table.AnyTable>(
  name: string,
  table: T,
  options: Options<T> = {},
): Policy<T> => {
  if (Table.meta(table).options?.["rowLevelSecurity"] === undefined) {
    throw new DeclarationError({
      message: `Policy ${name}: table ${Table.qualifiedName(table)} has no row-level security, so the policy would never apply; wrap it in Table.rowLevelSecurity`,
    });
  }
  const command = options.for ?? "all";
  if (command === "insert" && options.using !== undefined) {
    throw new DeclarationError({
      message: `Policy ${name}: an INSERT policy takes withCheck only`,
    });
  }
  if ((command === "select" || command === "delete") && options.withCheck !== undefined) {
    throw new DeclarationError({
      message: `Policy ${name}: a ${command.toUpperCase()} policy takes using only`,
    });
  }
  const condition = (c?: Condition<T>): Option.Option<string> =>
    Option.map(Option.fromUndefinedOr(c), (given) =>
      new Compiler(Dialect.postgres, true).node(
        (Predicate.isFunction(given) ? given(table) : given).node,
      ),
    );
  const m = Table.meta(table);
  return SchemaObject.make(
    {
      kind: "policy",
      // A policy's name is unique per table.
      name: `${name} on ${Table.qualifiedName(table)}`,
      snapshot: (ctx) => {
        const using = condition(options.using);
        const withCheck = condition(options.withCheck);
        return {
          dependsOn: [
            ctx.keyOf(table),
            ...(options.to ?? []).flatMap((g) => (Predicate.isString(g) ? [] : [ctx.keyOf(g)])),
          ],
          definition: {
            policy: name,
            table: m.sqlName,
            ...definedKeys({ tableNamespace: m.namespace }),
            as: options.as === "restrictive" ? "RESTRICTIVE" : "PERMISSIVE",
            // SAFETY: `command` is one of the commands whose upper case `PolicyDefinition["for"]`
            // lists.
            for: command.toUpperCase() as PolicyDefinition["for"],
            to: (options.to ?? ["public"]).map(roleSql),
            ...definedKeys({
              using: Option.getOrUndefined(using),
              withCheck: Option.getOrUndefined(withCheck),
            }),
          } satisfies PolicyDefinition,
        };
      },
    },
    { name, table },
  );
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const q = Dialect.postgres.quote;

const on = (d: PolicyDefinition) =>
  `${q(d.policy)} ON ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(d.tableNamespace), d.table)}`;

/** The migrator's renderer for `policy` objects. */
export const kinds = {
  policy: Migration.kind<PolicyDefinition>({
    create: (o) => {
      const d = o.definition;
      return [
        `CREATE POLICY ${on(d)} AS ${d.as} FOR ${d.for} TO ${d.to.join(", ")}${d.using !== undefined ? ` USING (${d.using})` : ""}${d.withCheck !== undefined ? ` WITH CHECK (${d.withCheck})` : ""}`,
      ];
    },
    drop: (o) => [`DROP POLICY IF EXISTS ${on(o.definition)}`],
    // ALTER POLICY changes roles and conditions; a condition can't be
    // removed, and the command and kind can't change: recreate for those.
    replace: (before, after) => {
      const b = before.definition;
      const a = after.definition;
      if (
        a.as !== b.as ||
        a.for !== b.for ||
        (b.using !== undefined && a.using === undefined) ||
        (b.withCheck !== undefined && a.withCheck === undefined)
      ) {
        return Option.none();
      }
      const parts = [
        ...(a.to.join() !== b.to.join() ? [`TO ${a.to.join(", ")}`] : []),
        ...(a.using !== b.using ? [`USING (${a.using})`] : []),
        ...(a.withCheck !== b.withCheck ? [`WITH CHECK (${a.withCheck})`] : []),
      ];
      return Option.some(
        Array.isReadonlyArrayEmpty(parts) ? [] : [`ALTER POLICY ${on(a)} ${parts.join(" ")}`],
      );
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
