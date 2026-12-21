import * as Match from "effect/Match";
import type { ConstraintSnapshot } from "../Constraint.ts";

type Of<T extends ConstraintSnapshot["type"]> = Extract<ConstraintSnapshot, { readonly type: T }>;

/** How a dialect writes the constraints whose SQL differs between dialects. */
export interface ConstraintSql {
  readonly columnList: (columns: ReadonlyArray<string>) => string;
  readonly unique: (c: Of<"unique">) => string;
  readonly foreignKey: (c: Of<"foreignKey">) => string;
  readonly exclude: (c: Of<"exclude">) => string;
}

/** A table constraint's definition, without its name or options. */
export const constraintBody = (c: ConstraintSnapshot, sql: ConstraintSql): string =>
  Match.value(c).pipe(
    Match.discriminatorsExhaustive("type")({
      primaryKey: (k) => `PRIMARY KEY (${sql.columnList(k.columns)})`,
      check: (k) => `CHECK (${k.expression})`,
      unique: sql.unique,
      foreignKey: sql.foreignKey,
      exclude: sql.exclude,
    }),
  );
