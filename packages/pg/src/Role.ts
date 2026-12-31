/**
 * Postgres roles and grants, declared with the schema:
 *
 *     const reader = Role.make("app_reader")
 *     const writer = Role.make("app_writer")
 *
 *     const app = Database.make("app", {
 *       users,
 *       posts,
 *       readAll: Role.grant(reader, ["SELECT"], [users, posts]),
 *       writePosts: Role.grant(writer, ["SELECT", "INSERT", "UPDATE", "DELETE"], [posts]),
 *       // every table in a schema, now and later
 *       readCore: Role.grant(reader, ["SELECT"], core),
 *     })
 *
 * A role is a `NOLOGIN` group role: something to grant privileges to, and
 * to grant to the login roles your services connect as (PlanetScale's
 * managed credentials, say). The migrator creates a role before its grants,
 * and drops its grants before the role. A role a grant uses need not be
 * declared on the database itself.
 *
 * Roles have no dependencies, so changing or recreating a table only re-runs
 * the grants on it: the role, and every login role that is a member of it,
 * stay. Changing a grant's privileges revokes and grants in place.
 *
 * Roles belong to the whole Postgres cluster, not one database, so creating
 * one that already exists adopts it (and dropping it drops it everywhere).
 *
 * A grant on tables in a schema other than `public` also grants `USAGE` on
 * that schema, and leaves it when the grant goes (another grant may need
 * it). A grant on a whole schema grants on every table and view in it,
 * `USAGE` on the schema, and the same privileges on tables the migrating
 * role creates there later (`ALTER DEFAULT PRIVILEGES`). Identity columns
 * need no sequence privileges; `serial` columns' sequences are not covered.
 */
import { Dialect, Migration, SchemaObject, type Snapshot, Table } from "@thomasfosterau/effect-orm";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import type { PgSchema } from "./PgSchema.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";

/** Table privileges a grant can give. */
export type Privilege =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "TRUNCATE"
  | "REFERENCES"
  | "TRIGGER";

const privilegeOrder: ReadonlyArray<Privilege> = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
];

export interface Role extends SchemaObject.SchemaObject {
  readonly name: string;
}

/** A group role: `CREATE ROLE <name> NOLOGIN`. */
export const make = (name: string): Role =>
  SchemaObject.make(
    { kind: "role", name, snapshot: () => ({ dependsOn: [], definition: {} }) },
    { name },
  );

/** What a grant is on: tables and views, or a whole schema (`public` by name). */
export type GrantTarget = ReadonlyArray<Table.AnyTable> | PgSchema | { readonly schema: string };

export interface GrantDefinition {
  readonly role: string;
  readonly privileges: ReadonlyArray<Privilege>;
  /** Tables and views, by namespace and name. */
  readonly relations?: ReadonlyArray<{ readonly name: string; readonly namespace?: string }>;
  /** Every table and view in this schema, now and later. */
  readonly schema?: string;
}

export interface Grant extends SchemaObject.SchemaObject {
  readonly role: Role;
  readonly privileges: ReadonlyArray<Privilege>;
}

const isRelations = (on: GrantTarget): on is ReadonlyArray<Table.AnyTable> =>
  globalThis.Array.isArray(on);

/**
 * Grant `privileges` on tables and views, or on a whole schema, to `role`.
 * A grant's identity is its role and target, so it can be declared once per
 * role and target; changing its privileges changes it in place.
 */
export const grant = (role: Role, privileges: ReadonlyArray<Privilege>, on: GrantTarget): Grant => {
  if (Array.isReadonlyArrayEmpty(privileges))
    throw new DeclarationError({ message: `Grant to ${role.name}: no privileges` });
  const sorted = privilegeOrder.filter((privilege) => privileges.includes(privilege));
  const relations = isRelations(on) ? on : undefined;
  if (relations !== undefined && Array.isReadonlyArrayEmpty(relations)) {
    throw new DeclarationError({ message: `Grant to ${role.name}: no tables` });
  }
  const schemaName =
    // SAFETY: what is left of the grant target after tables and `{ schema }` is a schema.
    relations !== undefined ? undefined : "schema" in on ? on.schema : (on as PgSchema).name;
  const target =
    relations !== undefined
      ? relations.map((relation) => Table.qualifiedName(relation)).join(",")
      : `schema ${schemaName}`;
  return SchemaObject.make(
    {
      kind: "grant",
      name: `${role.name} on ${target}`,
      snapshot: (ctx) => {
        const dependsOn = [ctx.keyOf(role)];
        if (relations !== undefined) {
          Array.forEach(relations, (relation) => {
            dependsOn.push(ctx.keyOf(relation));
          });
        } else if (SchemaObject.isSchemaObject(on)) {
          dependsOn.push(ctx.keyOf(on));
        }
        return {
          dependsOn,
          definition: {
            role: role.name,
            privileges: sorted,
            ...(relations !== undefined
              ? {
                  relations: relations.map((relation) => {
                    const tableMeta = Table.meta(relation);
                    return {
                      name: tableMeta.sqlName,
                      ...definedKeys({ namespace: tableMeta.namespace }),
                    };
                  }),
                }
              : { schema: schemaName ?? "" }),
          } satisfies GrantDefinition,
        };
      },
    },
    { role, privileges: sorted },
  );
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const pg = Dialect.postgres;
const quote = pg.quote;

const grantStatements = (grantDefinition: GrantDefinition): ReadonlyArray<string> => {
  const privileges = grantDefinition.privileges.join(", ");
  const role = quote(grantDefinition.role);
  if (grantDefinition.schema !== undefined) {
    const text = quote(grantDefinition.schema);
    return [
      `GRANT USAGE ON SCHEMA ${text} TO ${role}`,
      `GRANT ${privileges} ON ALL TABLES IN SCHEMA ${text} TO ${role}`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${text} GRANT ${privileges} ON TABLES TO ${role}`,
    ];
  }
  const relations = grantDefinition.relations ?? [];
  const namespaces = Array.dedupe(
    relations.flatMap((relation) => (relation.namespace === undefined ? [] : [relation.namespace])),
  );
  return [
    ...namespaces.map((namespace) => `GRANT USAGE ON SCHEMA ${quote(namespace)} TO ${role}`),
    `GRANT ${privileges} ON ${relations.map((relation) => Dialect.quoteQualified(pg, Option.fromUndefinedOr(relation.namespace), relation.name)).join(", ")} TO ${role}`,
  ];
};

const revokeStatements = (grantDefinition: GrantDefinition): ReadonlyArray<string> => {
  const privileges = grantDefinition.privileges.join(", ");
  const role = quote(grantDefinition.role);
  if (grantDefinition.schema !== undefined) {
    const text = quote(grantDefinition.schema);
    return [
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${text} REVOKE ${privileges} ON TABLES FROM ${role}`,
      `REVOKE ${privileges} ON ALL TABLES IN SCHEMA ${text} FROM ${role}`,
      `REVOKE USAGE ON SCHEMA ${text} FROM ${role}`,
    ];
  }
  const relations = grantDefinition.relations ?? [];
  return [
    `REVOKE ${privileges} ON ${relations.map((relation) => Dialect.quoteQualified(pg, Option.fromUndefinedOr(relation.namespace), relation.name)).join(", ")} FROM ${role}`,
  ];
};

/** The migrator's renderers for `role` and `grant` objects. */
export const kinds = {
  role: {
    // Roles are cluster-wide: adopt one that exists already.
    create: (objectSnapshot: Snapshot.ObjectSnapshot) => [
      `DO $$ BEGIN CREATE ROLE ${quote(objectSnapshot.name)} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    ],
    drop: (objectSnapshot: Snapshot.ObjectSnapshot) => [
      `DROP ROLE IF EXISTS ${quote(objectSnapshot.name)}`,
    ],
    replace: () => Option.some([]),
  },
  grant: Migration.kind<GrantDefinition>({
    create: (options) => grantStatements(options.definition),
    drop: (options) => revokeStatements(options.definition),
    replace: (before, after) =>
      Option.some([...revokeStatements(before.definition), ...grantStatements(after.definition)]),
  }),
} satisfies Record<string, Migration.KindRenderer>;

/** `GRANT <roles> TO <member>`: make a login role a member of declared roles. */
export const grantTo = (roles: ReadonlyArray<Role | string>, member: string): string =>
  `GRANT ${roles.map((role) => quote(Predicate.isString(role) ? role : role.name)).join(", ")} TO ${quote(member)}`;
