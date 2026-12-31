/** How the chain's failures become the kernel's. */
import {
  ConstraintViolated,
  StoredStateInvalid,
  type TransientFailure,
  VersionConflict,
} from "@thomasfosterau/effect-domain/Errors";
import * as SqlTransaction from "@thomasfosterau/effect-domain/SqlTransaction";
import type { DecodeError } from "@thomasfosterau/effect-orm/Connection";
import * as DatabaseError from "@thomasfosterau/effect-orm/DatabaseError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import { isSqlError } from "effect/sql/SqlError";
import type * as VersionChain from "../VersionChain.ts";

type WriteFailure =
  | VersionChain.ChainError
  | VersionChain.NodeAlreadyExists
  | VersionChain.NodeNotFound
  | VersionChain.StaleVersion
  | VersionChain.VersionConflict;

/** A failure the kernel has no name for: a driver failure worth a retry, or a defect. */
const fromDriver = (error: WriteFailure): Effect.Effect<never, TransientFailure> =>
  isSqlError(error) ? SqlTransaction.fromSqlError(error) : Effect.die(error);

/** The chain moved, or the id was taken, since the decision was made. */
const isConflict = (error: WriteFailure): boolean =>
  Predicate.isTagged(error, "NodeAlreadyExists") ||
  Predicate.isTagged(error, "NodeNotFound") ||
  Predicate.isTagged(error, "StaleVersion") ||
  Predicate.isTagged(error, "VersionConflict");

/**
 * A write's failure: a moved chain is `VersionConflict` (`AGG-001`) and a
 * named constraint `ConstraintViolated` (`AGG-003`).
 */
export const fromWrite =
  (aggregate: string, id: string) =>
  (
    error: WriteFailure,
  ): Effect.Effect<never, VersionConflict | ConstraintViolated | TransientFailure> => {
    if (isConflict(error)) return Effect.fail(new VersionConflict({ aggregate, id }));
    if (!DatabaseError.isConstraintViolation(error)) return fromDriver(error);
    const { table, detail } = error;
    return Option.match(error.constraint, {
      onNone: () => Effect.die(error),
      onSome: (constraint) =>
        Effect.fail(
          new ConstraintViolated({ aggregate, id, constraint, table, detail, cause: error }),
        ),
    });
  };

/** An instance stored in a shape the aggregate's schemas don't decode. */
export const storedStateInvalid =
  (aggregate: string, id: string) =>
  (error: Schema.SchemaError | DecodeError): StoredStateInvalid =>
    new StoredStateInvalid({ aggregate, id, message: error.message, cause: error });

/** A read's failure: a row its columns don't decode is `StoredStateInvalid` too. */
export const fromRead =
  (aggregate: string, id: string) =>
  (
    error: VersionChain.ChainError | StoredStateInvalid,
  ): Effect.Effect<never, StoredStateInvalid | TransientFailure> => {
    if (Predicate.isTagged(error, "StoredStateInvalid")) return Effect.fail(error);
    return Predicate.isTagged(error, "DecodeError")
      ? Effect.fail(storedStateInvalid(aggregate, id)(error))
      : fromDriver(error);
  };
