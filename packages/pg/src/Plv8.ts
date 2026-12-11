/**
 * PL/v8: functions written in TypeScript, in their own files.
 *
 * The declaration (name, typed arguments, return type, volatility...) is
 * the same as `Function.make`'s; the body is a file, bundled with esbuild
 * into the function's source when the migrator snapshots the database:
 *
 *     // schema.ts
 *     export const slugifySignature = Plv8.signature({
 *       args: { input: Column.text(), max: Column.integer().default(80) },
 *       returns: Column.text(),
 *       volatility: "immutable",
 *     })
 *     export const slugify = Plv8.make("slugify", slugifySignature,
 *       Plv8.file<typeof import("./functions/slugify.ts")>(import.meta.resolve("./functions/slugify.ts")))
 *
 *     const app = Database.make("app", Plv8.extension, posts, slugify)
 *     db.select({ slug: slugify({ input: posts.title }) }).from(posts)
 *
 *     // functions/slugify.ts
 *     import { Plv8 } from "@thomasfosterau/effect-orm-plv8"
 *     import type { slugifySignature } from "../schema.ts"
 *
 *     export default Plv8.implement<typeof slugifySignature>(({ input, max }) =>
 *       input.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, max))
 *
 * Both sides are checked: the file's arguments and result come from the
 * signature, and `Plv8.file<typeof import(...)>` checks the file's default
 * export against the declaration. The signature is its own value so that
 * the file can import its type without a cycle (a file typed by the
 * function it is the body of would be). `Plv8.make` also takes the
 * declaration inline, with an unchecked `Plv8.file(path)`.
 *
 * The file's default export gets the arguments as one object, by name, as
 * PL/v8 converts them: numbers, strings, booleans, `Date` for timestamps
 * and dates, parsed JSON, arrays (see `JsValue`). `@thomasfosterau/effect-orm-plv8`
 * has `Plv8Effect.implement` to run an Effect program there, with a SqlClient over
 * `plv8.execute`.
 *
 * A changed file changes the bundle, and so the function's body: the
 * migrator replaces it in place (`CREATE OR REPLACE`). Bundles do not
 * depend on the machine or directory they are built in, so an unchanged
 * file does not produce a migration. esbuild is an optional peer
 * dependency, needed wherever the database is snapshotted (generating
 * migrations), not by the app.
 */
import type * as BigDecimal from "effect/BigDecimal";
import type * as DateTime from "effect/DateTime";
import type { Requirement } from "@thomasfosterau/effect-orm";
import { Table } from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import * as Function from "./Function.ts";

/** The `plv8` extension. Declare it in the database of any PL/v8 function. */
export const extension: Extension.Extension<"plv8"> = Extension.make("plv8");

// ---------------------------------------------------------------------------
// JavaScript types
// ---------------------------------------------------------------------------

/**
 * The JavaScript value PL/v8 passes for a column of type `T` (what the
 * column decodes to): timestamps and dates are `Date`, `numeric` is a
 * number, `bigint` a JavaScript bigint, `bytea` a `Uint8Array`, JSON is
 * parsed, arrays are arrays. Anything else is as the column decodes it.
 * Checked against PL/v8 3.2.4 in the PL/v8 integration suite.
 */
export type JsValue<T> = T extends null
  ? null
  : T extends DateTime.DateTime
    ? Date
    : T extends BigDecimal.BigDecimal
      ? number
      : T extends ReadonlyArray<infer E>
        ? ReadonlyArray<JsValue<E>>
        : T;

/** The arguments an implementation gets: by name, as JavaScript values. */
export type JsArgs<A extends Function.Args> = {
  readonly [K in keyof A]: JsValue<Function.TypeOf<A[K]>>;
};

/** The JavaScript function implementing a function with arguments `A`, returning `Ret`. */
export type Implementation<A extends Function.Args, Ret> = (
  args: JsArgs<A>,
) => JsValue<Function.Returns<Ret>>;

/**
 * Carries the implementation's type, for `Plv8.implement<typeof x>` in
 * `@thomasfosterau/effect-orm-plv8`. Present in types only.
 */
export interface Signature<I> {
  readonly "~effect-orm/plv8": { readonly implementation: I };
}

/** A row of `T` as PL/v8 passes it, by the table's keys (not column names). */
export type JsRow<T extends Table.AnyTable> = {
  [K in keyof Table.Columns<T>]: JsValue<Table.ColumnType<Table.Columns<T>[K]>>;
};

type RowsFor<T extends Table.AnyTable, E> = E extends "INSERT"
  ? { readonly NEW: JsRow<T> }
  : E extends "UPDATE"
    ? { readonly NEW: JsRow<T>; readonly OLD: JsRow<T> }
    : E extends "DELETE"
      ? { readonly OLD: JsRow<T> }
      : {};

/**
 * What a trigger's implementation gets: one member per event, so testing
 * `TG_OP` narrows to the rows that event has.
 */
export type TriggerContext<
  T extends Table.AnyTable,
  E extends Function.TriggerEvent,
  F extends Function.ForEach,
> = E extends Function.TriggerEvent
  ? {
      readonly TG_OP: E;
      readonly TG_WHEN: "BEFORE" | "AFTER" | "INSTEAD OF";
      readonly TG_LEVEL: F;
      readonly TG_NAME: string;
      readonly TG_TABLE_NAME: string;
      readonly TG_TABLE_SCHEMA: string;
      readonly TG_ARGV: ReadonlyArray<string>;
    } & (F extends "ROW" ? RowsFor<T, E> : {})
  : never;

/** A trigger's implementation: the row to write (BEFORE), or `null` to skip it. */
export type TriggerImplementation<
  T extends Table.AnyTable,
  E extends Function.TriggerEvent,
  F extends Function.ForEach,
> = (ctx: TriggerContext<T, E, F>) => JsRow<T> | null | undefined | void;

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

export const JsBodyTypeId: unique symbol = Symbol.for("effect-orm-pg/Plv8/JsBody");
export type JsBodyTypeId = typeof JsBodyTypeId;

/** How to bundle a file. */
export interface FileOptions {
  /** The JavaScript version to compile to, for esbuild. @default "es2022" */
  readonly target?: string;
}

/**
 * A function's body in JavaScript, implemented by `I`: a file to bundle
 * (`file`) or source text (`source`).
 */
export interface JsBody<out I> {
  readonly [JsBodyTypeId]: { readonly I: (_: never) => I };
  /** The JavaScript to run: the bundle, ending in `return <entry>.default(...)`. */
  readonly code: (call: Call) => string;
}

/** How the body calls the implementation (`file`), or nothing (`source`). */
export interface Call {
  /** The argument to pass the default export, as a JavaScript expression. */
  readonly argument: string;
  /** Code that maps what the default export returned (`__result`) to what PL/v8 gets. */
  readonly result: string;
  /** Declarations the two need. */
  readonly prelude: string;
}

type NodeBuiltins = {
  readonly module: typeof import("node:module");
  readonly url: typeof import("node:url");
  readonly path: typeof import("node:path");
};

const node = (): NodeBuiltins => {
  const get = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
    ?.getBuiltinModule;
  if (get === undefined) throw new Error("Plv8.file: bundling needs Node.js (22.3 or later)");
  return {
    module: get("node:module") as NodeBuiltins["module"],
    url: get("node:url") as NodeBuiltins["url"],
    path: get("node:path") as NodeBuiltins["path"],
  };
};

type Esbuild = typeof import("esbuild");

const loadEsbuild = (from: string): Esbuild => {
  const { module } = node();
  for (const base of [from, import.meta.url]) {
    try {
      return module.createRequire(base)("esbuild") as Esbuild;
    } catch {}
  }
  throw new Error(
    "Plv8.file: bundling a PL/v8 function needs esbuild; add it to your dev dependencies",
  );
};

/** The file of web globals PL/v8 lacks, beside this one (`.ts` in the repo, `.js` published). */
const globals = (url: NodeBuiltins["url"]): string =>
  url.fileURLToPath(new URL(import.meta.url.replace(/Plv8(\.[cm]?[jt]s)$/, "Plv8Globals$1")));

/** The global the bundle assigns its exports to. */
const entry = "__effect_orm_plv8";

/** Bundle `path` for PL/v8: one script assigning the module's exports to `entry`. */
export const bundle = (path: string | URL, options: FileOptions = {}): string => {
  const { url, path: paths } = node();
  const file =
    path instanceof URL || path.startsWith("file:") ? url.fileURLToPath(path) : paths.resolve(path);
  const esbuild = loadEsbuild(url.pathToFileURL(file).href);
  let result;
  try {
    result = esbuild.buildSync({
      entryPoints: [file],
      // Paths are left out of the output, so the bundle is the same from any directory.
      absWorkingDir: paths.dirname(file),
      bundle: true,
      write: false,
      format: "iife",
      globalName: entry,
      platform: "neutral",
      mainFields: ["module", "main"],
      target: options.target ?? "es2022",
      // Whitespace and syntax only: names stay, for readable PL/v8 errors.
      minifyWhitespace: true,
      minifySyntax: true,
      legalComments: "none",
      charset: "utf8",
      define: { "process.env.NODE_ENV": '"production"' },
      // TextEncoder and TextDecoder, where the bundle uses them (see Plv8Globals).
      inject: [globals(url)],
      logLevel: "silent",
    });
  } catch (error) {
    const errors = (
      error as {
        errors?: ReadonlyArray<{ text: string; location?: { file: string; line: number } | null }>;
      }
    ).errors;
    const detail = errors?.length
      ? errors
          .map((e) => (e.location ? `${e.location.file}:${e.location.line}: ${e.text}` : e.text))
          .join("\n")
      : String(error);
    throw new Error(`Plv8.file: could not bundle ${file}:\n${detail}`);
  }
  return result.outputFiles[0]!.text.trim();
};

const makeJsBody = <I>(code: (call: Call) => string): JsBody<I> => ({
  [JsBodyTypeId]: { I: undefined as never },
  code,
});

/**
 * A file to bundle as the body. Its default export implements the function:
 * pass the module's type to check it against the declaration,
 *
 *     Plv8.file<typeof import("./functions/slugify.ts")>(import.meta.resolve("./functions/slugify.ts"))
 *
 * `path` is a file URL (as `import.meta.resolve` gives) or a path, relative
 * to the working directory. It is bundled when the database is snapshotted,
 * once.
 */
export const file = <M extends { readonly default: unknown } = { readonly default: any }>(
  path: string | URL,
  options?: FileOptions,
): JsBody<M["default"]> => {
  let bundled: string | undefined;
  const name = String(path).replace(/^.*[\\/]/, "");
  return makeJsBody((call) => {
    bundled ??= bundle(path, options);
    return [
      `// effect-orm: bundled from ${name}`,
      bundled,
      call.prelude,
      `var __impl = ${entry} && ${entry}.default;`,
      `if (typeof __impl !== "function") throw new Error(${JSON.stringify(`${name} must default-export the function's implementation`)});`,
      `var __result = __impl(${call.argument});`,
      `return ${call.result};`,
    ]
      .filter((line) => line.length > 0)
      .join("\n");
  });
};

/**
 * PL/v8 source as the body, as PL/v8 runs it: arguments by their SQL
 * names, `return` for the result. Not checked.
 */
export const source = (js: string): JsBody<any> => makeJsBody(() => js.trim());

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/** A PL/v8 function: callable in queries, needing the `plv8` extension. */
export type Plv8Function<A extends Function.Args, Ret> = Function.TypedFunction<
  A,
  Function.Returns<Ret>
> &
  Requirement.Requires<"plv8"> &
  Signature<Implementation<A, Ret>>;

/**
 * A declaration whose implementation's type can be imported by the
 * function's file without a cycle: pass it to `make`.
 */
export const signature = <
  const A extends Function.Args = {},
  Ret extends Function.AnyBuilder | undefined = undefined,
>(
  declaration: Function.Declaration<A, Ret>,
): Function.Declaration<A, Ret> & Signature<Implementation<A, Ret>> => declaration as any;

const withExtension = <D extends { readonly dependsOn?: ReadonlyArray<object> }>(d: D): D => ({
  ...d,
  dependsOn: [...(d.dependsOn ?? []), extension],
});

const jsKey = (key: string): string => JSON.stringify(key);

/**
 * Declare a PL/v8 function: the declaration as for `Function.make`, the
 * body a `file` (or `source`). See the module's documentation.
 */
export const make = <
  const A extends Function.Args = {},
  Ret extends Function.AnyBuilder | undefined = undefined,
>(
  name: string,
  declaration: Function.Declaration<A, Ret>,
  body: JsBody<NoInfer<Implementation<A, Ret>>>,
): Plv8Function<A, Ret> => {
  const names = Object.keys(declaration.args ?? {});
  const call: Call = {
    prelude: "",
    // Positionally: PL/v8 names the parameters after the arguments, but any
    // name that is not a JavaScript identifier would not survive that.
    argument: `{ ${names.map((n, i) => `${jsKey(n)}: arguments[${i}]`).join(", ")} }`,
    result: "__result",
  };
  return Function.make(name, withExtension(declaration), () =>
    Function.makeBody({ language: "plv8", render: () => body.code(call) }),
  ) as any;
};

/**
 * A row-mapping prelude: PL/v8's rows are by column name, the
 * implementation's by the table's keys.
 */
const rowMapping = (table: Table.AnyTable): string => {
  const pairs = Object.values(Table.meta(table).columns).map((col) => [col.key, col.name] as const);
  return [
    `var __columns = ${JSON.stringify(pairs)};`,
    `var __raw = function (row) { return typeof row === "undefined" ? undefined : row; };`,
    `var __toKeys = function (row) { if (row == null) return row; var out = {}; __columns.forEach(function (c) { out[c[0]] = row[c[1]]; }); return out; };`,
    `var __toRow = function (base, row) { if (row == null || typeof row !== "object") return row; var out = Object.assign({}, base); __columns.forEach(function (c) { if (c[0] in row) out[c[1]] = row[c[0]]; }); return out; };`,
    `var __NEW = __raw(NEW), __OLD = __raw(OLD);`,
  ].join("\n");
};

/** The declaration of a trigger function whose implementation's type a file can import. */
export const triggerSignature = <
  T extends Table.AnyTable,
  const E extends Function.TriggerEvent,
  F extends Function.ForEach = "ROW",
>(
  declaration: Function.TriggerDeclaration<T, E, F>,
): Function.TriggerDeclaration<T, E, F> & Signature<TriggerImplementation<T, E, F>> =>
  declaration as any;

/**
 * A PL/v8 trigger function, `RETURNS trigger`, for one table and some of
 * its events. The implementation gets `NEW` / `OLD` by the table's keys
 * and returns the row to write, or `null` to skip it:
 *
 *     export const touchSignature = Plv8.triggerSignature({ table: posts, events: ["UPDATE"] })
 *     export const touch = Plv8.trigger("posts_touch", touchSignature,
 *       Plv8.file<typeof import("./functions/touch.ts")>(import.meta.resolve("./functions/touch.ts")))
 *
 *     // functions/touch.ts
 *     export default Plv8.implement<typeof touchSignature>(({ NEW }) => ({ ...NEW, updatedAt: new Date() }))
 *
 * Attach it with `Trigger.make({ function })`, as any trigger function.
 */
export const trigger = <
  T extends Table.AnyTable,
  const E extends Function.TriggerEvent,
  F extends Function.ForEach = "ROW",
>(
  name: string,
  declaration: Function.TriggerDeclaration<T, E, F>,
  body: JsBody<NoInfer<TriggerImplementation<T, E, F>>>,
): Function.TriggerFunction<T, E, F> &
  Requirement.Requires<"plv8"> &
  Signature<TriggerImplementation<T, E, F>> => {
  const forEach = declaration.forEach ?? "ROW";
  const call: Call =
    forEach === "ROW"
      ? {
          prelude: rowMapping(declaration.table),
          argument:
            "{ NEW: __toKeys(__NEW), OLD: __toKeys(__OLD), TG_OP: TG_OP, TG_WHEN: TG_WHEN, TG_LEVEL: TG_LEVEL, TG_NAME: TG_NAME, TG_TABLE_NAME: TG_TABLE_NAME, TG_TABLE_SCHEMA: TG_TABLE_SCHEMA, TG_ARGV: TG_ARGV }",
          result: "__toRow(__NEW != null ? __NEW : __OLD, __result)",
        }
      : {
          prelude: "",
          argument:
            "{ TG_OP: TG_OP, TG_WHEN: TG_WHEN, TG_LEVEL: TG_LEVEL, TG_NAME: TG_NAME, TG_TABLE_NAME: TG_TABLE_NAME, TG_TABLE_SCHEMA: TG_TABLE_SCHEMA, TG_ARGV: TG_ARGV }",
          result: "null",
        };
  return Function.trigger(name, withExtension(declaration), () =>
    Function.makeBody({ language: "plv8", render: () => body.code(call) }),
  ) as any;
};
