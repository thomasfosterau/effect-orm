import * as Schema from "effect/Schema";
import { Database, eq, Index, Table, View } from "@thomasfosterau/effect-orm";
import { Column, Function, Trigger, Type } from "../src/index.ts";

export const mood = Type.enum("mood", ["happy", "sad"]);
export const email = Type.domain("email", "text", Schema.String, {
  check: "VALUE ~ '^[^@]+@[^@]+$'",
});

export const touch = Function.trigger(
  "touch_updated_at",
  `BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END`,
);

export const people = Table.make("people", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.domainOf(email).unique(),
  mood: Column.enumOf(mood).default("happy"),
  age: Column.integer().nullable(),
  settings: Column.jsonb(Schema.Struct({ theme: Schema.Literals(["light", "dark"]) })).default({
    theme: "light",
  }),
  updatedAt: Column.timestamp().named("updated_at").nullable(),
});

export const notes = Table.make("notes", {
  id: Column.integer().autoIncrement(),
  personId: Column.integer()
    .named("person_id")
    .references(() => people.id),
  body: Column.text(),
  pinned: Column.boolean().default(false),
});

export const happyPeople = View.make("happy_people", (queryBuilders) =>
  queryBuilders
    .select({ id: people.id, name: people.name, age: people.age })
    .from(people)
    .where(eq(people.mood, "happy")),
);

export const notesByPerson = Index.make("notes_person_idx", notes, [notes.personId]);

export const peopleTouch = Trigger.make("people_touch", {
  table: people,
  timing: "BEFORE",
  events: ["UPDATE"],
  function: touch,
});

export const app = Database.make("app", {
  people,
  notes,
  happyPeople,
  notesByPerson,
  touch,
  peopleTouch,
});
