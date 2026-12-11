/**
 * SQLite's built-in math functions (`SQLITE_ENABLE_MATH_FUNCTIONS`, on in
 * `node:sqlite`, D1 and libSQL), typed:
 *
 *     db.select({ distance: MathFunctions.sqrt(sql`${dx} * ${dx} + ${dy} * ${dy}`) }).from(points)
 *
 * A function returns NULL when an argument is NULL, and the ones with a
 * restricted domain (`sqrt(-1)`, `ln(0)`, `acos(2)`) return NULL outside it,
 * so their results are always nullable.
 *
 * The functions are compiled into SQLite, so `MathFunctions.extension` loads
 * nothing; declare it in a database to record that the database relies on
 * them.
 */
import { type Expr, make, SqlNumber } from "@thomasfosterau/effect-orm/Expr";
import * as Schema from "effect/Schema";
import * as Extension from "./Extension.ts";
import { call, type NullIf, type Num, type TablesOf, type TypeOf } from "./internal/fn.ts";

const number = (node: ReturnType<typeof call>) => make<any, any>(node, Schema.NullOr(SqlNumber));

/** A function defined for every number: NULL only for a NULL argument. */
type Total = <X extends Num>(x: X) => Expr<NullIf<TypeOf<X>, number>, TablesOf<X>>;
/** A function defined on part of the numbers: NULL outside it. */
type Partial = <X extends Num>(x: X) => Expr<number | null, TablesOf<X>>;
type Binary = <X extends Num, Y extends Num>(
  x: X,
  y: Y,
) => Expr<number | null, TablesOf<X> | TablesOf<Y>>;

const total =
  (name: string): Total =>
  (x) =>
    number(call(name, [x]));
const partial =
  (name: string): Partial =>
  (x) =>
    number(call(name, [x]));
const binary =
  (name: string): Binary =>
  (x, y) =>
    number(call(name, [x, y]));

/** `acos(x)`, in radians. NULL outside [-1, 1]. */
export const acos: Partial = partial("acos");
/** `acosh(x)`. NULL below 1. */
export const acosh: Partial = partial("acosh");
/** `asin(x)`, in radians. NULL outside [-1, 1]. */
export const asin: Partial = partial("asin");
/** `asinh(x)`. */
export const asinh: Total = total("asinh");
/** `atan(x)`, in radians. */
export const atan: Total = total("atan");
/** `atan2(y, x)`: the angle of the point (x, y), in radians. */
export const atan2: Binary = binary("atan2");
/** `atanh(x)`. NULL outside (-1, 1). */
export const atanh: Partial = partial("atanh");
/** `ceil(x)`: the least integer not below `x`. */
export const ceil: Total = total("ceil");
/** `cos(x)`, `x` in radians. */
export const cos: Total = total("cos");
/** `cosh(x)`. */
export const cosh: Total = total("cosh");
/** `degrees(x)`: radians to degrees. */
export const degrees: Total = total("degrees");
/** `exp(x)`: e to the power `x`. */
export const exp: Total = total("exp");
/** `floor(x)`: the greatest integer not above `x`. */
export const floor: Total = total("floor");
/** `ln(x)`: the natural logarithm. NULL for `x <= 0`. */
export const ln: Partial = partial("ln");
/** `log10(x)`. NULL for `x <= 0`. */
export const log10: Partial = partial("log10");
/** `log2(x)`. NULL for `x <= 0`. */
export const log2: Partial = partial("log2");
/** `log(base, x)`: the logarithm of `x` in `base`. (`log(x)` alone is `log10`.) */
export const log: Binary = binary("log");
/** `mod(x, y)`: the remainder of `x / y`. NULL when `y` is 0. */
export const mod: Binary = binary("mod");
/** `pi()`. */
export const pi = (): Expr<number> => make(call("pi", []), SqlNumber);
/** `pow(x, y)`: `x` to the power `y`. */
export const pow: Binary = binary("pow");
/** `radians(x)`: degrees to radians. */
export const radians: Total = total("radians");
/** `sin(x)`, `x` in radians. */
export const sin: Total = total("sin");
/** `sinh(x)`. */
export const sinh: Total = total("sinh");
/** `sqrt(x)`. NULL for `x < 0`. */
export const sqrt: Partial = partial("sqrt");
/** `tan(x)`, `x` in radians. */
export const tan: Total = total("tan");
/** `tanh(x)`. */
export const tanh: Total = total("tanh");
/** `trunc(x)`: `x` without its fractional part, toward zero. */
export const trunc: Total = total("trunc");

const functions = {
  acos,
  acosh,
  asin,
  asinh,
  atan,
  atan2,
  atanh,
  ceil,
  cos,
  cosh,
  degrees,
  exp,
  floor,
  ln,
  log10,
  log2,
  log,
  mod,
  pi,
  pow,
  radians,
  sin,
  sinh,
  sqrt,
  tan,
  tanh,
  trunc,
};

/** What `MathFunctions.extension` brings: the functions of this module. */
export type Members = typeof functions;

/** The math functions, compiled into SQLite, with the functions as members. */
export const extension: Extension.Extension<"math_functions", never, Members> = Extension.make(
  "math_functions",
  { members: () => functions },
);
