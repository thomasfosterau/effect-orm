import { describe, expect, it } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Column, Composite } from "../src/index.ts";

/** Fields as `parseRow` gives them: `undefined` for NULL. */
const fieldsOf = (fields: ReadonlyArray<string | undefined>) => fields.map(Option.fromUndefinedOr);

describe("Composite text form", () => {
  it.each([
    ["()", [undefined]],
    ["(,)", [undefined, undefined]],
    ["(a,)", ["a", undefined]],
    ["(,b)", [undefined, "b"]],
    ['("",b)', ["", "b"]],
    ['("a,b","say ""hi""","back\\\\slash")', ["a,b", 'say "hi"', "back\\slash"]],
    ["(1 Main St,Melbourne,3000,f,)", ["1 Main St", "Melbourne", "3000", "f", undefined]],
  ] as const)("parses %s", (text, fields) => {
    expect(Composite.parseRow(text)).toEqual(Option.some(fieldsOf(fields)));
  });

  it("refuses malformed text", () => {
    expect(Composite.parseRow("a,b")).toEqual(Option.none());
    expect(Composite.parseRow('("a"x)')).toEqual(Option.none());
    expect(Composite.parseRow('("a)')).toEqual(Option.none());
  });

  it("formats what it parses", () => {
    const fields = fieldsOf(["a,b", undefined, 'say "hi"', "back\\slash", ""]);
    expect(Composite.parseRow(Composite.formatRow(fields))).toEqual(Option.some(fields));
  });
});

describe("Composite json fields", () => {
  const doc = Composite.make("doc", { body: Column.jsonb(Schema.Struct({ n: Schema.Finite })) });
  const decode = Schema.decodeUnknownExit(doc.codec);

  it("decodes a json field from its text", () => {
    expect(decode('("{""n"": 1}")')).toStrictEqual(Exit.succeed({ body: { n: 1 } }));
  });

  it("fails to decode malformed json instead of throwing", () => {
    const exit = decode('("{not json")');
    expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true);
  });
});
