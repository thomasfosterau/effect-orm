import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/**
 * A `date` a driver parsed into a JS `Date`. postgres.js gives UTC midnight,
 * node-postgres local midnight: UTC midnight is read in UTC, anything else
 * in local time.
 */
const dateText = (d: Date): string => {
  const utc =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0;
  const [y, m, day] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
    : [d.getFullYear(), d.getMonth(), d.getDate()];
  return `${pad(y, 4)}-${pad(m + 1, 2)}-${pad(day, 2)}`;
};

/** `YYYY-MM-DD`, from the text or the `Date` a driver returns. */
export const DateText: Schema.Codec<string, string | Date> = Schema.Union([
  Schema.String,
  Schema.Date,
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => (P.isString(value) ? value : dateText(value)),
      encode: (value) => value,
    }),
  ),
);

/** A date as its `YYYY-MM-DD` text. */
export type DateText = typeof DateText.Type;
