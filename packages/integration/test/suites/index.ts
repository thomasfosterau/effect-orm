import type { Harness } from "../harness.ts";
import { aggregates } from "./aggregates.ts";
import { client } from "./client.ts";
import { crud } from "./crud.ts";
import { errors } from "./errors.ts";
import { joins } from "./joins.ts";
import { json } from "./json.ts";
import { migrations } from "./migrations.ts";
import { repository } from "./repository.ts";
import { select } from "./select.ts";
import { transactions } from "./transactions.ts";
import { types } from "./types.ts";
import { views } from "./views.ts";

/** Every shared suite. Each one is a function of the harness it runs against. */
export const suites: ReadonlyArray<(h: Harness) => void> = [
  crud,
  select,
  joins,
  aggregates,
  types,
  json,
  transactions,
  errors,
  views,
  client,
  repository,
  migrations,
];
