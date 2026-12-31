import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";

interface ColumnType {
  /** The name Postgres prints, without modifiers or array brackets. */
  readonly name: string;
  readonly modifiers: Option.Option<ReadonlyArray<number>>;
  readonly dimensions: number;
}

const aliases = HashMap.make(
  ["int2", "smallint"],
  ["int4", "integer"],
  ["int", "integer"],
  ["int8", "bigint"],
  ["decimal", "numeric"],
  ["float4", "real"],
  ["float8", "double precision"],
  ["float", "double precision"],
  ["bool", "boolean"],
  ["character varying", "varchar"],
  ["character", "char"],
  ["bpchar", "char"],
  ["timestamptz", "timestamp with time zone"],
  ["timestamp without time zone", "timestamp"],
  ["timetz", "time with time zone"],
  ["time without time zone", "time"],
  ["bit varying", "varbit"],
);

const parse = (type: string): ColumnType => {
  const dimensions = type.match(/\[\d*\]/g)?.length ?? 0;
  const element = type.replace(/\[\d*\]/g, "").trim();
  // A quoted name is a declared type's: an enum, domain, composite or range.
  if (element.startsWith('"')) return { name: element, modifiers: Option.none(), dimensions };
  const modifiers = Option.map(Option.fromNullishOr(/\(([^)]*)\)/.exec(element)), (match) =>
    (match[1] ?? "").split(",").map(Number),
  );
  const name = element
    .replace(/\([^)]*\)/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return { name: Option.getOrElse(HashMap.get(aliases, name), () => name), modifiers, dimensions };
};

const integers = HashSet.make("smallint", "integer", "bigint");

/** Types whose modifier only limits the values, so that taking it off keeps them. */
const limited = HashSet.make(
  "varchar",
  "varbit",
  "numeric",
  "time",
  "time with time zone",
  "timestamp",
  "timestamp with time zone",
  "vector",
  "halfvec",
  "sparsevec",
  "geometry",
  "geography",
);

/** Types without modifiers that hold every value of another, besides `text`. */
const wider = HashMap.make(
  ["smallint", ["real", "double precision"]],
  ["integer", ["double precision"]],
  ["real", ["double precision"]],
  ["boolean", ["integer"]],
  ["date", ["timestamp"]],
  ["jsonb", ["json"]],
  ["cidr", ["inet"]],
  ["text", ["citext"]],
  ["varchar", ["citext"]],
);

const scaleOf = (modifiers: ReadonlyArray<number>) => modifiers[1] ?? 0;

/** The same type with other modifiers: a longer `varchar`, a `numeric` with as many decimals. */
const keepsModifiers = (before: ColumnType, after: ColumnType): boolean => {
  if (Option.isNone(after.modifiers))
    return Option.isNone(before.modifiers) || HashSet.has(limited, after.name);
  if (Option.isNone(before.modifiers)) return false;
  const from = before.modifiers.value;
  const to = after.modifiers.value;
  // Too many digits before the decimal point is an error; decimals are rounded.
  if (after.name === "numeric") return scaleOf(to) >= scaleOf(from);
  const [was = 0] = from;
  const [is = 0] = to;
  return from.length === 1 && to.length === 1 && /^(varchar|char|varbit|time)/.test(after.name)
    ? is >= was
    : false;
};

/** Whether every value of a `before` is one of a numeric without rounding. */
const isWhole = (type: ColumnType) =>
  HashSet.has(integers, type.name) ||
  (type.name === "numeric" && Option.exists(type.modifiers, (size) => scaleOf(size) === 0));

/**
 * Whether `USING column::after` keeps every value of a `before` column, or
 * fails. Casts that round, truncate or reformat (`double precision` to
 * `integer`, `varchar(20)` to `varchar(10)`, `timestamptz` to `date`) don't,
 * and a cast this doesn't know is taken not to. An integer too big for a
 * smaller type is an error in Postgres, so it isn't lost.
 */
export const keepsValues = (before: string, after: string): boolean => {
  const from = parse(before);
  const to = parse(after);
  if (from.dimensions !== to.dimensions) return false;
  if (from.name === to.name) return keepsModifiers(from, to);
  if (isWhole(from) && HashSet.has(integers, to.name)) return true;
  if (HashSet.has(integers, from.name) && to.name === "numeric")
    return Option.getOrElse(Option.map(to.modifiers, scaleOf), () => 0) >= 0;
  if (Option.isSome(to.modifiers)) return false;
  // Every type prints as text and back.
  if (to.name === "text" || to.name === "varchar") return true;
  return Option.exists(HashMap.get(wider, from.name), (types) => types.includes(to.name));
};
