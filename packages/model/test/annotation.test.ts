import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Annotation } from "../src/index.ts";

const text = { column: "stored_as", kind: "text", notNull: false } as const;

describe("Annotation.fieldColumns", () => {
  const annotated = Annotation.dbColumn(Schema.String, text);

  it.each([
    ["optionalKey", Schema.optionalKey(annotated)],
    ["optional", Schema.optional(annotated)],
    ["NullOr", Schema.NullOr(annotated)],
    ["UndefinedOr", Schema.UndefinedOr(annotated)],
    ["OptionFromNullOr", Schema.OptionFromNullOr(annotated)],
    ["several", Schema.optionalKey(Schema.NullOr(annotated))],
  ])("finds the annotation inside %s", (_, field) => {
    expect(Annotation.fieldColumns({ field })).toEqual({ field: text });
    expect(Annotation.columnName("field", field)).toBe("stored_as");
  });

  it("finds none on an element or one member of several", () => {
    expect(
      Annotation.fieldColumns({
        list: Schema.Array(annotated),
        either: Schema.Union([annotated, Schema.Int]),
      }),
    ).toEqual({});
    expect(Annotation.columnName("list", Schema.Array(annotated))).toBe("list");
  });
});

describe("Annotation.numericBounds", () => {
  const atLeast = Schema.isGreaterThanOrEqualTo;

  it.each([
    ["the stricter of two minimums", Schema.Finite.check(atLeast(1), atLeast(3)), { minimum: 3 }],
    [
      "an exclusive bound over an equal inclusive one",
      Schema.Finite.check(Schema.isGreaterThan(3), atLeast(3)),
      { exclusiveMinimum: 3 },
    ],
    [
      "checks inside a nullable schema",
      Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
      { minimum: 1, maximum: 5 },
    ],
    [
      "checks inside an Option",
      Schema.OptionFromNullOr(Schema.Int.check(atLeast(1))),
      { minimum: 1 },
    ],
  ])("reads %s", (_, schema, bounds) => {
    expect(Annotation.numericBounds(schema)).toEqual(Option.some(bounds));
  });

  it.each([
    ["Schema.Int alone", Schema.Int],
    ["a length check", Schema.String.check(Schema.isMinLength(3))],
    [
      "a custom check",
      Schema.Finite.check(
        Schema.makeFilter((value) => value > 3, {
          identifier: "AboveThree",
          title: "AboveThree",
          description: "a number above three",
        }),
      ),
    ],
    ["the elements of a collection", Schema.HashSet(Schema.Int.check(atLeast(1)))],
  ])("finds none for %s", (_, schema) => {
    expect(Annotation.numericBounds(schema)).toEqual(Option.none());
  });
});

describe("Annotation.literalValues", () => {
  it.each([
    ["nullable literals", Schema.NullOr(Schema.Literals(["a", "b"])), ["a", "b"]],
    ["an Option of one", Schema.OptionFromNullOr(Schema.Literal(1)), [1]],
    [
      "a union of overlapping unions",
      Schema.Union([Schema.Literals(["a", "b"]), Schema.Literals(["b", "c"])]),
      ["a", "b", "c"],
    ],
  ])("reads %s", (_, schema, values) => {
    expect(Annotation.literalValues(schema)).toEqual(Option.some(values));
  });

  it.each([
    ["a partly open union", Schema.Union([Schema.Literal("a"), Schema.String])],
    ["boolean literals", Schema.Literal(true)],
    ["null alone", Schema.Null],
  ])("finds none for %s", (_, schema) => {
    expect(Annotation.literalValues(schema)).toEqual(Option.none());
  });
});

describe("Annotation.dbTable", () => {
  it("marks the model itself, without an own key a copy would carry", () => {
    const model = { fields: {} };
    const marked = Annotation.dbTable(model, { name: "articles" });
    expect(marked).toBe(model);
    expect(Annotation.readDbTable(model)).toEqual(Option.some({ name: "articles" }));
    expect(Annotation.readDbTable({ ...model })).toEqual(Option.none());
  });
});
