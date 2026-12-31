/**
 * Writes a schema the size of the largest app (about 200 tables and 150
 * views in one database) and queries over it, for `run.ts` to type-check.
 */
import * as Array from "effect/Array";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TABLES = 200;
export const VIEWS = 150;
export const QUERIES = 60;

const kinds = [
  "text()",
  "text().nullable()",
  "integer()",
  "integer().nullable()",
  "boolean().default(false)",
  "timestamp().defaultSql(Column.nowSql)",
  "doublePrecision().nullable()",
  'literals(["draft", "published", "archived"]).default("draft")',
  "jsonb(Meta).nullable()",
] as const;

const table = (index: number) => {
  const cols = [`    id: Column.integer().primaryKey(),`];
  const sum = 6 + (index % 6);
  for (let code = 0; code < sum; code++)
    cols.push(`    c${code}: Column.${kinds[(index + code) % kinds.length]},`);
  // Two foreign keys into earlier tables, like owner and parent references.
  for (const [key, to] of [
    ["ownerId", 0],
    ["parentId", Math.max(0, index - 1 - (index % 7))],
  ] as const)
    if (index > 0)
      cols.push(`    ${key}: Column.integer().nullable().references(() => t${to}.id),`);
  return `export const t${index} = Table.make("t${index}", {\n${cols.join("\n")}\n});`;
};

const view = (value: number) => {
  const firstRemainder = (value * 7) % TABLES;
  const secondRemainder = (value * 7 + 3) % TABLES;
  return `export const v${value} = View.make("v${value}", (q) =>
  q
    .select({ id: t${firstRemainder}.id, label: t${firstRemainder}.c0, other: t${secondRemainder}.c0 })
    .from(t${firstRemainder})
    .leftJoin(t${secondRemainder}, eq(t${secondRemainder}.id, t${firstRemainder}.id))
    .where(isNotNull(t${firstRemainder}.c0)),
);`;
};

const schema = () => {
  const out = [
    `import * as Schema from "effect/Schema";`,
    `import { Database, eq, isNotNull, Table, View } from "@thomasfosterau/effect-orm";`,
    `import { Column } from "@thomasfosterau/effect-orm-pg";`,
    ``,
    `const Meta = Schema.Struct({ tags: Schema.Array(Schema.String) });`,
    ``,
  ];
  for (let index = 0; index < TABLES; index++) out.push(table(index));
  for (let value = 0; value < VIEWS; value++) out.push(view(value));
  const objects = [
    ...globalThis.Array.from({ length: TABLES }, (_, index) => `t${index}`),
    ...globalThis.Array.from({ length: VIEWS }, (_, index) => `v${index}`),
  ];
  // Declared the way a large schema would be: one group per domain of 25 objects.
  const groups: globalThis.Array<string> = [];
  for (let group = 0; group * 25 < objects.length; group++) {
    out.push(
      `const g${group} = Database.group(${objects.slice(group * 25, group * 25 + 25).join(", ")});`,
    );
    groups.push(`g${group}`);
  }
  out.push(`export const app = Database.make("app", ${groups.join(", ")});`);
  return out.join("\n") + "\n";
};

const query = (quotient: number) => {
  const firstRemainder = (quotient * 11) % TABLES;
  const secondRemainder = (quotient * 11 + 5) % TABLES;
  const thirdRemainder = quotient % VIEWS;
  const templates = [
    `  yield* db.select({ id: t${firstRemainder}.id, x: t${firstRemainder}.c0, y: t${secondRemainder}.c1 }).from(t${firstRemainder}).innerJoin(t${secondRemainder}, eq(t${secondRemainder}.ownerId, t${firstRemainder}.id)).where(and(eq(t${firstRemainder}.id, 1), isNotNull(t${secondRemainder}.c0))).orderBy(desc(t${firstRemainder}.id)).limit(20);`,
    `  yield* db.select().from(t${firstRemainder}).leftJoin(t${secondRemainder}, eq(t${secondRemainder}.parentId, t${firstRemainder}.id)).where(exists(db.select({ id: t${secondRemainder}.id }).from(t${secondRemainder}).correlate(t${firstRemainder}).where(eq(t${secondRemainder}.ownerId, t${firstRemainder}.id))));`,
    `  yield* db.insert(t${firstRemainder}).values(row${firstRemainder}).returning({ id: t${firstRemainder}.id });`,
    `  yield* db.update(t${firstRemainder}).set({ c0: c0${firstRemainder} }).where(eq(t${firstRemainder}.id, 1));`,
    `  yield* db.select({ id: v${thirdRemainder}.id, label: v${thirdRemainder}.label, n: count() }).from(v${thirdRemainder}).groupBy(v${thirdRemainder}.id, v${thirdRemainder}.label);`,
    `  yield* db.select({ id: t${firstRemainder}.id }).from(t${firstRemainder}).union(db.select({ id: t${secondRemainder}.id }).from(t${secondRemainder})).orderBy("id");`,
  ];
  return Array.getUnsafe(templates, quotient % templates.length);
};

const queries = () => {
  const used = new Set<number>();
  const body: globalThis.Array<string> = [];
  for (let quotient = 0; quotient < QUERIES; quotient++) {
    body.push(query(quotient));
    if (quotient % 6 === 2 || quotient % 6 === 3) used.add((quotient * 11) % TABLES);
  }
  const decls = [...used].flatMap((index) => [
    `declare const row${index}: Table.Insert<typeof s.t${index}>;`,
    `declare const c0${index}: Table.Select<typeof s.t${index}>["c0"];`,
  ]);
  const names = new Set<string>();
  for (let index = 0; index < TABLES; index++) names.add(`t${index}`);
  for (let value = 0; value < VIEWS; value++) names.add(`v${value}`);
  return [
    `import * as Effect from "effect/Effect";`,
    `import { and, type Client, count, desc, eq, exists, isNotNull, type Table } from "@thomasfosterau/effect-orm";`,
    `import * as s from "./schema.ts";`,
    `const { ${[...names].join(", ")} } = s;`,
    ...decls,
    `export const program = (db: Client.Client<typeof s.app>) => Effect.gen(function* () {`,
    ...body,
    `});`,
  ].join("\n");
};

export const generate = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "schema.ts"), schema());
  writeFileSync(join(dir, "queries.ts"), queries());
};
