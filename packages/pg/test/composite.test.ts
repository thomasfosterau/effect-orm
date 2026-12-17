import { describe, expect, it } from "vite-plus/test";
import { Composite } from "../src/index.ts";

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
    expect(Composite.parseRow(text)).toEqual(fields);
  });

  it("refuses malformed text", () => {
    expect(Composite.parseRow("a,b")).toBeUndefined();
    expect(Composite.parseRow('("a"x)')).toBeUndefined();
    expect(Composite.parseRow('("a)')).toBeUndefined();
  });

  it("formats what it parses", () => {
    const fields = ["a,b", undefined, 'say "hi"', "back\\slash", ""];
    expect(Composite.parseRow(Composite.formatRow(fields))).toEqual(fields);
  });
});
