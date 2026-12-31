/** Core's portable columns decoding the cells each driver returns. */
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { Column as Portable } from "@thomasfosterau/effect-orm";

const decodeFailure = (schema: Schema.Codec<unknown, unknown>, input: unknown) =>
  Result.match(Schema.decodeUnknownResult(schema)(input), {
    onSuccess: () => "decoded",
    onFailure: (error) => error.message,
  });

describe("portable column decoding", () => {
  const timestamp = Portable.timestamp().schema;
  const boolean = Portable.boolean().schema;
  const at = DateTime.makeUnsafe(1_700_000_000_000);

  it("a timestamp decodes each driver's form with the member that reads it", () => {
    const decode = Schema.decodeUnknownSync(timestamp);
    expect(
      [
        new Date(1_700_000_000_000),
        1_700_000_000_000,
        1_700_000_000_000n,
        "2023-11-14T22:13:20.000Z",
      ].map((input) => decode(input)),
    ).toEqual([at, at, at, at]);
    // Only the member for the input's type is tried, so only its issue shows.
    expect(decodeFailure(timestamp, 1.5)).toBe("Expected an integer");
    expect(decodeFailure(timestamp, "soon")).toBe("Expected a valid UTC DateTime string");
    expect(decodeFailure(timestamp, new Date(Number.NaN))).toBe("Expected a valid Date");
  });

  it("a timestamp and a boolean still encode as before", () => {
    const encoded = Schema.encodeSync(timestamp)(at);
    expect(encoded).toBeInstanceOf(Date);
    expect(encoded).toEqual(new Date(1_700_000_000_000));
    expect(Schema.encodeSync(boolean)(true)).toBe(true);
    expect(Schema.encodeSync(boolean)(false)).toBe(false);
  });

  it("a boolean decodes true, 1 and 1n, and rejects other numbers", () => {
    const decode = Schema.decodeUnknownSync(boolean);
    expect([true, false, 1, 0, 1n, 0n].map((other) => decode(other))).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
    expect(decodeFailure(boolean, 2)).toBe("Expected 0 | 1");
    expect(decodeFailure(boolean, 2n)).toBe("Expected 0 | 1");
  });
});
