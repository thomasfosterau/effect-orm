// Declarations whose implementations live beside this file. The function
// files import these types only, so their bundles hold none of the ORM.
import { Table } from "@thomasfosterau/effect-orm";
import { Column, Plv8 } from "../../../src/index.ts";

export const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  slug: Column.text().nullable(),
  updatedAt: Column.timestamp().named("updated_at").nullable(),
});

export const slugifySignature = Plv8.signature({
  args: { input: Column.text(), max: Column.integer().default(80) },
  returns: Column.text(),
  volatility: "immutable",
});

export const nextSlugSignature = Plv8.signature({
  args: { title: Column.text() },
  returns: Column.text(),
});

export const touchSignature = Plv8.triggerSignature({
  table: posts,
  events: ["INSERT", "UPDATE"],
});
