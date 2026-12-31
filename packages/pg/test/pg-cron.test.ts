import { assert, describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import { Database, Dialect, Snapshot } from "@thomasfosterau/effect-orm";
import { PgCron } from "../src/index.ts";

/** The stored snapshot of one job, as the migrator diffs it. */
const snapshotOf = (job: PgCron.Job<"nightly">) => {
  const found = Snapshot.fromDatabase(
    Database.make("app", PgCron.extension, job),
    Dialect.postgres,
  ).objects.find((objectSnapshot) => objectSnapshot.kind === "cronJob");
  assert(found !== undefined);
  return found;
};

const replace = (before: PgCron.Job<"nightly">, after: PgCron.Job<"nightly">) => {
  const render = PgCron.kinds["cronJob"]?.replace;
  assert(render !== undefined);
  return render(snapshotOf(before), snapshotOf(after));
};

describe("pg_cron jobs, changed in place", () => {
  it("schedules the name again, which keeps the job's id and history", () => {
    expect(
      replace(
        PgCron.job("nightly", "0 3 * * *", "VACUUM"),
        PgCron.job("nightly", "0 4 * * *", "VACUUM"),
      ),
    ).toEqual(Option.some([`SELECT cron.schedule('nightly', '0 4 * * *', 'VACUUM')`]));
  });

  it("re-activates a job that was paused, since scheduling it again doesn't", () => {
    expect(
      replace(
        PgCron.job("nightly", "0 3 * * *", "VACUUM", { active: false }),
        PgCron.job("nightly", "0 3 * * *", "VACUUM"),
      ),
    ).toEqual(
      Option.some([
        `SELECT cron.schedule('nightly', '0 3 * * *', 'VACUUM')`,
        `SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'nightly'), active => true)`,
      ]),
    );
  });

  it("recreates a job that moves to another database or user", () => {
    expect(
      replace(
        PgCron.job("nightly", "0 3 * * *", "VACUUM"),
        PgCron.job("nightly", "0 3 * * *", "VACUUM", { database: "other" }),
      ),
    ).toEqual(Option.none());
  });
});
