import { Plv8 } from "@thomasfosterau/effect-orm-plv8";
import type { touchSignature } from "./schema.ts";

export default Plv8.implement<typeof touchSignature>((ctx) => {
  if (ctx.TG_OP === "UPDATE" && ctx.NEW.title === ctx.OLD.title) return ctx.NEW;
  return { ...ctx.NEW, updatedAt: new Date("2026-01-01T00:00:00Z") };
});
