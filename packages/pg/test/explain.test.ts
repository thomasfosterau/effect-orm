import * as Cause from "effect/Cause";
import * as Array from "effect/Array";
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";
import { Explain } from "../src/index.ts";

const run = (json: unknown) => Effect.runSyncExit(Explain.fromJson(json));
const failsTyped = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && !Cause.hasDies(exit.cause);

describe("Explain.fromJson", () => {
  it("reads a plan from text or parsed JSON", () => {
    const output = [
      {
        Plan: {
          "Node Type": "Nested Loop",
          "Total Cost": 2,
          Plans: [{ "Node Type": "Index Scan", "Index Name": "posts_author_idx" }],
        },
        "Planning Time": 0.1,
      },
    ];
    Array.forEach([output, jsonText(output)], (json) => {
      const exit = run(json);
      expect(Exit.isSuccess(exit)).toBe(true);
      const plan = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(plan?.root.plans[0]?.indexName).toEqual(Option.some("posts_author_idx"));
      expect(plan?.indexes).toEqual(["posts_author_idx"]);
    });
  });

  it("fails with a schema error on output it does not recognise", () => {
    expect(failsTyped(run("not json"))).toBe(true);
    expect(failsTyped(run([{ Plan: { "Node Type": 1 } }]))).toBe(true);
  });
});
