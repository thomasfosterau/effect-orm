// What PL/v8 passes for each type, to check `Plv8.JsValue` against.
import { Plv8 } from "@thomasfosterau/effect-orm-plv8";
import type { typesSignature } from "./schema.ts";

const kind = (value: unknown): string =>
  value === null
    ? "null"
    : value instanceof Date
      ? "Date"
      : value instanceof Uint8Array
        ? "Uint8Array"
        : Array.isArray(value)
          ? `Array<${value.map(kind).join(",")}>`
          : typeof value;

export default Plv8.implement<typeof typesSignature>((args) =>
  JSON.stringify(Object.fromEntries(Object.entries(args).map(([k, v]) => [k, kind(v)]))),
);
