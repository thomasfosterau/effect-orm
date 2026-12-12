import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column as Pg } from "@thomasfosterau/effect-orm-pg";

const users = Table.make("users", { id: Pg.integer().autoIncrement(), name: Pg.text() });

export const app = Database.make("app", { users });
export const analytics = Database.make("analytics", {
  events: Table.make("events", { id: Pg.integer().autoIncrement() }),
});
export const notADatabase = { name: "app" };
