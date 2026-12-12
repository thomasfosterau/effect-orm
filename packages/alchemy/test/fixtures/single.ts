import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column as Pg } from "@thomasfosterau/effect-orm-pg";

export const users = Table.make("users", { id: Pg.integer().autoIncrement(), name: Pg.text() });
export const app = Database.make("app", { users });
