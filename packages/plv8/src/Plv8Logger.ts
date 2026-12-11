/**
 * Effect's logs, through `plv8.elog`: they reach the client as notices and
 * the server log according to `client_min_messages` and `log_min_messages`.
 *
 * Errors and fatal logs go out as `WARNING`: `ERROR` would abort the call.
 */
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import { type Api, type Level, level as globalLevel } from "./Plv8.ts";

const levels: Record<LogLevel.LogLevel, keyof typeof Level | undefined> = {
  All: "DEBUG5",
  Trace: "DEBUG2",
  Debug: "DEBUG1",
  Info: "INFO",
  Warn: "WARNING",
  Error: "WARNING",
  Fatal: "WARNING",
  None: undefined,
};

const text = (message: unknown): string => {
  const parts = Array.isArray(message) ? message : [message];
  return parts
    .map((part) => (typeof part === "string" ? part : (JSON.stringify(part) ?? String(part))))
    .join(" ");
};

/** Logs with `plv8.elog`, at the closest Postgres level. */
export const logger: Logger.Logger<unknown, void> = /* @__PURE__ */ Logger.make(
  ({ message, logLevel, cause }) => {
    const level = levels[logLevel];
    const plv8 = (globalThis as { plv8?: Pick<Api, "elog"> }).plv8;
    if (level === undefined || plv8 === undefined) return;
    const failure = cause.reasons.length === 0 ? "" : `\n${Cause.pretty(cause)}`;
    plv8.elog(globalLevel(level), text(message) + failure);
  },
);

/** Replaces the default loggers with `logger`. */
export const layer: Layer.Layer<never> = /* @__PURE__ */ Logger.layer([logger]);
