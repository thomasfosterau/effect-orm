import * as Array from "effect/Array";
import * as Record from "effect/Record";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";

/** An extension index's `with` (left out when it sets no parameter) and `where`. */
export const withAndWhere = <W>(
  withOptions: Readonly<globalThis.Record<string, string | number>>,
  where?: W,
) =>
  definedKeys({
    with: Array.isReadonlyArrayNonEmpty(Record.keys(withOptions)) ? withOptions : undefined,
    where,
  });
