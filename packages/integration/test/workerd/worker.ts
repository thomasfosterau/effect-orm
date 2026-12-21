import { eq, Query } from "@thomasfosterau/effect-orm";
import * as Dialect from "@thomasfosterau/effect-orm/Dialect";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import * as Schema from "effect/Schema";

class UnexpectedSql extends Schema.TaggedError<UnexpectedSql>()("UnexpectedSql", {
  message: Schema.String,
}) {}

const notes = Sqlite.Table.make("notes", {
  id: Sqlite.Column.integer().primaryKey(),
  body: Sqlite.Column.text(),
});
const events = Pg.Table.make("events", {
  id: Pg.Column.uuid().primaryKey(),
  at: Pg.Column.timestamp(),
});

export default {
  test() {
    const sqlite = Query.unbound
      .select({ body: notes.body })
      .from(notes)
      .where(eq(notes.id, 1))
      .toSQL(Dialect.sqlite);
    const pg = Query.unbound.select({ id: events.id }).from(events).toSQL(Dialect.postgres);
    if (!sqlite.sql.includes('"notes"') || !pg.sql.includes('"events"')) {
      throw new UnexpectedSql({ message: `unexpected SQL: ${sqlite.sql} / ${pg.sql}` });
    }
  },
};
