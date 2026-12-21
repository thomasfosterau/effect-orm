import * as Arr from "effect/Array";
import * as R from "effect/Record";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";

/** An extension index's `with` (left out when it sets no parameter) and `where`. */
export const withAndWhere = <W>(
  withOptions: Readonly<Record<string, string | number>>,
  where: W | undefined,
) =>
  definedKeys({
    with: Arr.isReadonlyArrayNonEmpty(R.keys(withOptions)) ? withOptions : undefined,
    where,
  });
