import { Table } from "@thomasfosterau/effect-orm";
import { Column } from "@thomasfosterau/effect-orm-pg";
import { describe, expect, it } from "vite-plus/test";
import { DerivationError } from "../src/Derive.ts";
import { makeReferenceRegistry } from "../src/References.ts";

const people = Table.make("people", {
  id: Column.uuid().primaryKey(),
  displayName: Column.text().named("display_name"),
});

describe("makeReferenceRegistry", () => {
  it("resolves lazily, so a target may register after the reference is made", () => {
    const registry = makeReferenceRegistry();
    const thunk = registry.resolve({ table: "people", column: "id" });
    registry.register(people);
    expect(thunk()).toBe(people.id);
  });

  it("finds a column by property key or by SQL name", () => {
    const registry = makeReferenceRegistry();
    registry.register(people);
    expect(registry.resolve({ table: "people", column: "displayName" })()).toBe(people.displayName);
    expect(registry.resolve({ table: "people", column: "display_name" })()).toBe(
      people.displayName,
    );
  });

  it("throws a DerivationError for an unregistered table or a missing column", () => {
    const registry = makeReferenceRegistry();
    expect(registry.resolve({ table: "people", column: "id" })).toThrow(/register\(people\)/);
    registry.register(people);
    expect(registry.resolve({ table: "people", column: "age" })).toThrow(DerivationError);
  });

  it("keeps registries apart", () => {
    const one = makeReferenceRegistry();
    one.register(people);
    expect(makeReferenceRegistry().resolve({ table: "people", column: "id" })).toThrow(
      DerivationError,
    );
  });
});
