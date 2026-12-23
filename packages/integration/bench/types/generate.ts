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

const table = (i: number) => {
  const cols = [`    id: Column.integer().primaryKey(),`];
  const n = 6 + (i % 6);
  for (let c = 0; c < n; c++) cols.push(`    c${c}: Column.${kinds[(i + c) % kinds.length]},`);
  // Two foreign keys into earlier tables, like owner and parent references.
  for (const [k, to] of [
    ["ownerId", 0],
    ["parentId", Math.max(0, i - 1 - (i % 7))],
  ] as const)
    if (i > 0) cols.push(`    ${k}: Column.integer().nullable().references(() => t${to}.id),`);
  return `export const t${i} = Table.make("t${i}", {\n${cols.join("\n")}\n});`;
};

const view = (v: number) => {
  const a = (v * 7) % TABLES;
  const b = (v * 7 + 3) % TABLES;
  return `export const v${v} = View.make("v${v}", (q) =>
  q
    .select({ id: t${a}.id, label: t${a}.c0, other: t${b}.c0 })
    .from(t${a})
    .leftJoin(t${b}, eq(t${b}.id, t${a}.id))
    .where(isNotNull(t${a}.c0)),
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
  for (let i = 0; i < TABLES; i++) out.push(table(i));
  for (let v = 0; v < VIEWS; v++) out.push(view(v));
  const objects = [
    ...globalThis.Array.from({ length: TABLES }, (_, i) => `t${i}`),
    ...globalThis.Array.from({ length: VIEWS }, (_, v) => `v${v}`),
  ];
  // Declared the way a large schema would be: one group per domain of 25 objects.
  const groups: globalThis.Array<string> = [];
  for (let g = 0; g * 25 < objects.length; g++) {
    out.push(`const g${g} = Database.group(${objects.slice(g * 25, g * 25 + 25).join(", ")});`);
    groups.push(`g${g}`);
  }
  out.push(`export const app = Database.make("app", ${groups.join(", ")});`);
  return out.join("\n") + "\n";
};

const query = (q: number) => {
  const a = (q * 11) % TABLES;
  const b = (q * 11 + 5) % TABLES;
  const v = q % VIEWS;
  const templates = [
    `  yield* db.select({ id: t${a}.id, x: t${a}.c0, y: t${b}.c1 }).from(t${a}).innerJoin(t${b}, eq(t${b}.ownerId, t${a}.id)).where(and(eq(t${a}.id, 1), isNotNull(t${b}.c0))).orderBy(desc(t${a}.id)).limit(20);`,
    `  yield* db.select().from(t${a}).leftJoin(t${b}, eq(t${b}.parentId, t${a}.id)).where(exists(db.select({ id: t${b}.id }).from(t${b}).correlate(t${a}).where(eq(t${b}.ownerId, t${a}.id))));`,
    `  yield* db.insert(t${a}).values(row${a}).returning({ id: t${a}.id });`,
    `  yield* db.update(t${a}).set({ c0: c0${a} }).where(eq(t${a}.id, 1));`,
    `  yield* db.select({ id: v${v}.id, label: v${v}.label, n: count() }).from(v${v}).groupBy(v${v}.id, v${v}.label);`,
    `  yield* db.select({ id: t${a}.id }).from(t${a}).union(db.select({ id: t${b}.id }).from(t${b})).orderBy("id");`,
  ];
  return Array.getUnsafe(templates, q % templates.length);
};

const queries = () => {
  const used = new Set<number>();
  const body: globalThis.Array<string> = [];
  for (let q = 0; q < QUERIES; q++) {
    body.push(query(q));
    if (q % 6 === 2 || q % 6 === 3) used.add((q * 11) % TABLES);
  }
  const decls = [...used].flatMap((i) => [
    `declare const row${i}: Table.Insert<typeof s.t${i}>;`,
    `declare const c0${i}: Table.Select<typeof s.t${i}>["c0"];`,
  ]);
  const names = new Set<string>();
  for (let i = 0; i < TABLES; i++) names.add(`t${i}`);
  for (let v = 0; v < VIEWS; v++) names.add(`v${v}`);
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
