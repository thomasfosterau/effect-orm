/**
 * `CREATE TABLE` from table definitions. Enough to bootstrap tests and
 * examples; a real migration story (diffing, a `drizzle-kit` equivalent) is
 * future work and would plug into `effect/sql/Migrator`.
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { SqlError } from "effect/sql/SqlError"
import { Database } from "./Database.ts"
import { type Dialect, sqlite } from "./Dialect.ts"
import { tablesOf } from "./Expr.ts"
import * as Table from "./Table.ts"

const literal = (value: unknown): string => {
  if (value === null) return "NULL"
  if (typeof value === "number" || typeof value === "bigint") return String(value)
  if (typeof value === "boolean") return value ? "1" : "0"
  return `'${String(value).replace(/'/g, "''")}'`
}

export const createTable = (table: Table.AnyTable, options?: { readonly ifNotExists?: boolean; readonly dialect?: Dialect }): string => {
  const d = options?.dialect ?? sqlite
  const m = Table.meta(table)
  const lines = Object.values(m.columns).map((col) => {
    const cfg = col.config
    let line = `${d.quote(col.name)} ${cfg.sqlType}`
    if (cfg.primaryKey) line += " PRIMARY KEY"
    if (cfg.autoIncrement) line += " AUTOINCREMENT"
    if (cfg.notNull && !cfg.primaryKey) line += " NOT NULL"
    if (cfg.unique) line += " UNIQUE"
    if (cfg.defaultValue) line += ` DEFAULT ${literal(Schema.encodeUnknownSync(col.schema)(cfg.defaultValue.value))}`
    if (cfg.defaultSql) line += ` DEFAULT ${cfg.defaultSql}`
    if (cfg.references) {
      const ref = cfg.references()
      if (ref.node._tag !== "Column") throw new Error(`${m.name}.${col.key} must reference a column`)
      const [refTable] = [...tablesOf(ref.node)]
      line += ` REFERENCES ${d.quote(refTable!)}(${d.quote(ref.node.name)})`
    }
    return line
  })
  return `CREATE TABLE ${options?.ifNotExists ? "IF NOT EXISTS " : ""}${d.quote(m.sqlName)} (\n  ${lines.join(",\n  ")}\n)`
}

/** Create every table, in order, inside the current `Database`. */
export const create = (...tables: ReadonlyArray<Table.AnyTable>): Effect.Effect<void, SqlError, Database> =>
  Effect.gen(function*() {
    const db = yield* Database
    for (const t of tables) yield* db.client.unsafe(createTable(t, { dialect: db.dialect }))
  })
