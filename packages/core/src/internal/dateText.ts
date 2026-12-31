import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const pad = (count: number, width: number) => String(count).padStart(width, "0");

/**
 * A `date` a driver parsed into a JS `Date`. postgres.js gives UTC midnight,
 * node-postgres local midnight: UTC midnight is read in UTC, anything else
 * in local time.
 */
const dateText = (date: Date): string => {
  const utc =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;
  const [yValue, size, day] = utc
    ? [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
    : [date.getFullYear(), date.getMonth(), date.getDate()];
  return `${pad(yValue, 4)}-${pad(size + 1, 2)}-${pad(day, 2)}`;
};

/** `YYYY-MM-DD`, from the text or the `Date` a driver returns. */
export const DateText: Schema.Codec<string, string | Date> = Schema.Union([
  Schema.String,
  Schema.Date,
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => (Predicate.isString(value) ? value : dateText(value)),
      encode: (value) => value,
    }),
  ),
);

/** A date as its `YYYY-MM-DD` text. */
export type DateText = typeof DateText.Type;
