/**
 * The shared suites, plus the Postgres-only suite, against a real Postgres
 * server at POSTGRES_URL (one schema per test). Skipped without POSTGRES_URL.
 *
 *     POSTGRES_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm vp test
 */
import { describe } from "vite-plus/test";
import { postgres as h } from "./harness.ts";
import { suites } from "./suites/index.ts";
import { postgresJson } from "./suites/json-dialects.ts";
import { postgresFunctions } from "./suites/pg-functions.ts";
import { postgresColumns } from "./suites/pg-columns.ts";
import { postgresArrays } from "./suites/pg-arrays.ts";
import { postgresCollations } from "./suites/pg-collations.ts";
import { postgresConstraints } from "./suites/pg-constraints.ts";
import { postgresComposites } from "./suites/pg-composites.ts";
import { postgresExplain } from "./suites/pg-explain.ts";
import { postgresChannels } from "./suites/pg-channels.ts";
import { postgresMaintenance } from "./suites/pg-maintenance.ts";
import { postgresCursors } from "./suites/pg-cursors.ts";
import { postgresTableOptions } from "./suites/pg-table-options.ts";
import { postgresComments } from "./suites/pg-comments.ts";
import { postgresIndexes } from "./suites/pg-indexes.ts";
import { postgresMoreObjects } from "./suites/pg-more-objects.ts";
import { postgresRoutines } from "./suites/pg-routines.ts";
import { postgresPolicies } from "./suites/pg-policies.ts";
import { postgresSession } from "./suites/pg-session.ts";
import { postgresRanges } from "./suites/pg-ranges.ts";
import { postgresSequences } from "./suites/pg-sequences.ts";
import { postgresExtensions } from "./suites/pg-extensions.ts";
import { postgresOpsExtensions } from "./suites/pg-ops-extensions.ts";
import { postgresPostgis } from "./suites/pg-postgis.ts";
import { postgresSearch } from "./suites/pg-search.ts";
import { postgresOnly } from "./suites/postgres.ts";

describe.skipIf(!h.available)(h.name, () => {
  for (const suite of suites) suite(h);
  postgresOnly(h);
  postgresColumns(h);
  postgresArrays(h);
  postgresRanges(h);
  postgresPolicies(h);
  postgresCollations(h);
  postgresSession(h);
  postgresConstraints(h);
  postgresComposites(h);
  postgresExplain(h);
  postgresChannels(h);
  postgresMaintenance(h);
  postgresCursors(h);
  postgresTableOptions(h);
  postgresComments(h);
  postgresIndexes(h);
  postgresMoreObjects(h);
  postgresRoutines(h);
  postgresSequences(h);
  postgresFunctions(h);
  postgresJson(h);
  postgresSearch(h);
  postgresPostgis(h);
  postgresExtensions(h);
  postgresOpsExtensions(h);
});
