// Declarations for the PL/v8 suite; the function files beside this one
// import their types only.
import * as Schema from "effect/Schema";
import { Table } from "@thomasfosterau/effect-orm";
import { Column, Plv8 } from "@thomasfosterau/effect-orm-pg";

export const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  slug: Column.text().nullable().unique(),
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

export const claimSlugSignature = Plv8.signature({
  args: { id: Column.integer(), slug: Column.text() },
  returns: Column.boolean(),
});

export const touchSignature = Plv8.triggerSignature({
  table: posts,
  events: ["INSERT", "UPDATE"],
});

export const typesSignature = Plv8.signature({
  args: {
    big: Column.bigint(),
    num: Column.numeric(),
    at: Column.timestamp(),
    doc: Column.jsonb(Schema.Struct({ a: Schema.Number })),
    ints: Column.integer().array(),
    bytes: Column.bytea(),
  },
  returns: Column.text(),
});
