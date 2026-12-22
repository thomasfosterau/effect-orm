/**
 * Postgres `interval` values. An interval keeps months, days and
 * microseconds apart, as Postgres does: a month is not a fixed number of
 * days, nor a day of hours (across a daylight saving change).
 *
 *     const week = Interval.make({ days: 7 })
 *     Interval.toDuration(Interval.make({ hours: 2 })) // Option.some of a 2 hour Duration
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

/** An interval: whole months, whole days, and microseconds. */
export interface Interval {
  readonly months: number;
  readonly days: number;
  readonly microseconds: number;
}

/** The parts of an interval, each optional and added together. */
export interface IntervalParts {
  readonly years?: number;
  readonly months?: number;
  readonly weeks?: number;
  readonly days?: number;
  readonly hours?: number;
  readonly minutes?: number;
  readonly seconds?: number;
  readonly milliseconds?: number;
  readonly microseconds?: number;
}

/** An interval from its parts: `Interval.make({ months: 1, days: 2 })`. */
export const make = (parts: IntervalParts): Interval => ({
  months: (parts.years ?? 0) * 12 + (parts.months ?? 0),
  days: (parts.weeks ?? 0) * 7 + (parts.days ?? 0),
  microseconds: Math.round(
    (parts.hours ?? 0) * 3_600_000_000 +
      (parts.minutes ?? 0) * 60_000_000 +
      (parts.seconds ?? 0) * 1_000_000 +
      (parts.milliseconds ?? 0) * 1_000 +
      (parts.microseconds ?? 0),
  ),
});

/**
 * The interval as a `Duration`, counting a day as 24 hours. `none` when it
 * has months, which have no fixed length.
 */
export const toDuration = (interval: Interval): Option.Option<Duration.Duration> =>
  interval.months !== 0
    ? Option.none()
    : Option.some(
        Duration.micros(BigInt(interval.days) * 86_400_000_000n + BigInt(interval.microseconds)),
      );

/** A `Duration` as an interval of microseconds. */
export const fromDuration = (duration: Duration.Duration): Interval => ({
  months: 0,
  days: 0,
  microseconds: Math.round(Duration.toMillis(duration) * 1000),
});

const units = HashMap.fromIterable<string, (n: number) => Partial<Interval>>(
  R.toEntries({
    year: (n) => ({ months: n * 12 }),
    mon: (n) => ({ months: n }),
    month: (n) => ({ months: n }),
    day: (n) => ({ days: n }),
    week: (n) => ({ days: n * 7 }),
    hour: (n) => ({ microseconds: n * 3_600_000_000 }),
    min: (n) => ({ microseconds: n * 60_000_000 }),
    minute: (n) => ({ microseconds: n * 60_000_000 }),
    sec: (n) => ({ microseconds: n * 1_000_000 }),
    second: (n) => ({ microseconds: n * 1_000_000 }),
  }),
);

/**
 * Parse Postgres's default (`IntervalStyle = postgres`) output, such as
 * `1 year 2 mons -3 days +04:05:06.5`, or ISO 8601 (`P1Y2M3DT4H5M6S`).
 */
export const parse = (text: string): Option.Option<Interval> => {
  const t = text.trim();
  if (t.startsWith("P") || t.startsWith("-P")) return parseIso(t);
  let months = 0;
  let days = 0;
  let micros = 0;
  const re = /([+-]?\d+(?:\.\d+)?)\s+([a-z]+)|([+-]?)(\d+):(\d\d)(?::(\d\d(?:\.\d+)?))?/gy;
  let i = 0;
  while (i < t.length) {
    while (t[i] === " ") i++;
    if (i >= t.length) break;
    re.lastIndex = i;
    const m = re.exec(t);
    if (!m) return Option.none();
    i = re.lastIndex;
    if (m[2] !== undefined) {
      const unit = HashMap.get(units, m[2].replace(/s$/, ""));
      if (Option.isNone(unit)) return Option.none();
      const part = unit.value(Number(m[1]));
      months += part.months ?? 0;
      days += part.days ?? 0;
      micros += part.microseconds ?? 0;
    } else {
      const sign = m[3] === "-" ? -1 : 1;
      micros +=
        sign *
        (Number(m[4]) * 3_600_000_000 + Number(m[5]) * 60_000_000 + Number(m[6] ?? 0) * 1_000_000);
    }
  }
  return Option.some({ months, days, microseconds: Math.round(micros) });
};

const parseIso = (text: string): Option.Option<Interval> => {
  const m =
    /^(-)?P(?:(-?\d+)Y)?(?:(-?\d+)M)?(?:(-?\d+)W)?(?:(-?\d+)D)?(?:T(?:(-?\d+)H)?(?:(-?\d+)M)?(?:(-?\d+(?:\.\d+)?)S)?)?$/.exec(
      text,
    );
  if (!m) return Option.none();
  const sign = m[1] ? -1 : 1;
  const n = (s: string | undefined) => (s === undefined ? 0 : Number(s) * sign);
  return Option.some(
    make({
      years: n(m[2]),
      months: n(m[3]),
      weeks: n(m[4]),
      days: n(m[5]),
      hours: n(m[6]),
      minutes: n(m[7]),
      seconds: n(m[8]),
    }),
  );
};

/** ISO 8601, which Postgres reads whatever its `IntervalStyle`. */
export const format = (interval: Interval): string => {
  const seconds = interval.microseconds / 1_000_000;
  return `P${interval.months}M${interval.days}DT${seconds}S`;
};

const IntervalStruct = Schema.Struct({
  months: Schema.Int,
  days: Schema.Int,
  microseconds: Schema.Int,
});

/** `interval` as an `Interval`, from Postgres's text output. @internal */
export const IntervalFromText: Schema.Codec<Interval, string> = Schema.String.pipe(
  Schema.decodeTo(
    IntervalStruct,
    SchemaTransformation.transformEffect({
      decode: (text: string) =>
        Effect.mapError(
          Effect.fromOption(parse(text)),
          () => new SchemaIssue.InvalidValue({ message: "Expected an interval" }, text),
        ),
      encode: (v: Interval) => Effect.succeed(format(v)),
    }),
  ),
);
/** The type `IntervalFromText` decodes to. */
export type IntervalFromText = typeof IntervalFromText.Type;

/** `interval` as a `Duration`: an interval with months fails to decode. @internal */
export const DurationFromText: Schema.Codec<Duration.Duration, string> = IntervalFromText.pipe(
  Schema.decodeTo(
    Schema.Duration,
    SchemaTransformation.transformEffect({
      decode: (v: Interval) =>
        Effect.mapError(
          Effect.fromOption(toDuration(v)),
          () =>
            new SchemaIssue.InvalidValue(
              { message: "An interval with months has no fixed Duration" },
              v,
            ),
        ),
      encode: (d: Duration.Duration) => Effect.succeed(fromDuration(d)),
    }),
  ),
);
