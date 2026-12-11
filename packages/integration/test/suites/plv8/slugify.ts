import { Plv8 } from "@thomasfosterau/effect-orm-plv8";
import type { slugifySignature } from "./schema.ts";

export default Plv8.implement<typeof slugifySignature>(({ input, max }) =>
  input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max),
);
