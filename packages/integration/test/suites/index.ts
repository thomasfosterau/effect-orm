import type { Harness } from "../harness.ts";
import { aggregates } from "./aggregates.ts";
import { client } from "./client.ts";
import { combining } from "./combining.ts";
import { ctes } from "./ctes.ts";
import { crud } from "./crud.ts";
import { errors } from "./errors.ts";
import { expressions } from "./expressions.ts";
import { fragments } from "./fragments.ts";
import { fromSchema } from "./from-schema.ts";
import { dialectFunctions } from "./dialectFunctions.ts";
import { functions } from "./functions.ts";
import { joins } from "./joins.ts";
import { relations } from "./relations.ts";
import { resolver } from "./resolver.ts";
import { locking } from "./locking.ts";
import { json } from "./json.ts";
import { migrations } from "./migrations.ts";
import { portable } from "./portable.ts";
import { reactivity } from "./reactivity.ts";
import { repository } from "./repository.ts";
import { select } from "./select.ts";
import { streaming } from "./streaming.ts";
import { subqueries } from "./subqueries.ts";
import { transactionOptions } from "./transaction-options.ts";
import { transactions } from "./transactions.ts";
import { tracing } from "./tracing.ts";
import { types } from "./types.ts";
import { versions } from "./versions.ts";
import { views } from "./views.ts";
import { windows } from "./windows.ts";
import { writesFrom } from "./writesFrom.ts";
import { conflicts } from "./conflicts.ts";
import { sources } from "./sources.ts";
import { merge } from "./merge.ts";
import { properties } from "./properties.ts";

/** Every shared suite. Each one is a function of the harness it runs against. */
export const suites: ReadonlyArray<(h: Harness) => void> = [
  crud,
  writesFrom,
  conflicts,
  merge,
  select,
  streaming,
  joins,
  subqueries,
  sources,
  combining,
  ctes,
  locking,
  aggregates,
  windows,
  expressions,
  functions,
  dialectFunctions,
  types,
  portable,
  json,
  transactions,
  transactionOptions,
  errors,
  fragments,
  versions,
  views,
  fromSchema,
  tracing,
  client,
  resolver,
  relations,
  repository,
  migrations,
  reactivity,
  properties,
];
