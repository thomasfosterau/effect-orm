/**
 * A config file as another commit has it, loadable beside the working copy.
 * The commit's files go in a temporary folder with no `node_modules`, so
 * packages resolve as they do from the working copy. A workspace package
 * resolves to source there, which is read from the commit instead.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import { CliError } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: message, userMessage: message }));

/** A path or a URL, not a package (or a `#` import, which can name one). */
const notAPackage = /^(\.|\/|[a-z]+:)/;

/** Run git in `cwd` for its output. Fails with what it printed. */
const git = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Readonly<globalThis.Record<string, string>> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make("git", [...args], { cwd, env, extendEnv: true, stdin: "ignore" }),
  );
  const text = (stream: typeof handle.stdout) => Stream.mkString(Stream.decodeText(stream));
  const [out, err, code] = yield* Effect.all(
    [text(handle.stdout), text(handle.stderr), handle.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0) return yield* fail(`git ${args[0]} failed: ${String.trim(err)}`);

  return String.trim(out);
}, Effect.scoped);

/**
 * What a file imports, for one under `tree`: packages as from `repo`, and
 * source from `tree`. Both are folder URLs, and `resolve` is Node's own
 * resolution from a parent.
 */
export const resolveIn = <R extends { readonly url: string }>(
  tree: string,
  repo: string,
  specifier: string,
  parent: string,
  resolve: (parent: string) => R,
): R => {
  if (!parent.startsWith(tree) || notAPackage.test(specifier)) return resolve(parent);
  const resolved = resolve(repo + parent.slice(tree.length));
  const isSource = resolved.url.startsWith(repo) && !resolved.url.includes("/node_modules/");
  return isSource ? { ...resolved, url: tree + resolved.url.slice(repo.length) } : resolved;
};

/** While the scope is open, files under `tree` import packages as from `repo`, and source from `tree`. */
const withResolver = (tree: string, repo: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      // Not an import of `node:module`, so this module loads where there is none.
      const { registerHooks } = globalThis.process.getBuiltinModule("node:module");
      // SAFETY: the types are of a newer Node than may be running.
      if ((registerHooks as unknown) === undefined)
        return yield* fail("--base needs Node 22.15 or later");

      return registerHooks({
        resolve: (specifier, context, next) =>
          context.parentURL === undefined
            ? next(specifier, context)
            : resolveIn(tree, repo, specifier, context.parentURL, (parentURL) =>
                next(specifier, { ...context, parentURL }),
              ),
      });
    }),
    (hooks) => Effect.sync(() => hooks.deregister()),
  );

/**
 * The path of `file` as the commit `ref` has it, if it does. While the scope
 * is open, importing it loads the commit's own source.
 */
export const checkout = Effect.fn("effect-orm.cli.checkout")(function* (ref: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* fs.realPath(path.resolve(file));
  const repo = yield* fs.realPath(
    yield* git(path.dirname(config), ["rev-parse", "--show-toplevel"]),
  );
  const commit = yield* git(repo, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]).pipe(
    Effect.catchTag("UserError", () =>
      fail(
        `There is no commit "${ref}" in this clone. If CI made a shallow one, fetch the branch first: git fetch --depth=1 origin trunk, then --base FETCH_HEAD.`,
      ),
    ),
  );
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "effect-orm-base-" }));
  const tree = path.join(dir, "tree");
  yield* fs.makeDirectory(tree);
  // An index of its own leaves the repository's, and its worktrees, alone.
  const env = { GIT_INDEX_FILE: path.join(dir, "index") };
  yield* git(repo, ["read-tree", commit], env);
  yield* git(repo, ["checkout-index", "--all", `--prefix=${tree}/`], env);

  const copy = path.join(tree, path.relative(repo, config));
  if (!(yield* fs.exists(copy))) return Option.none<string>();
  const url = (folder: string) => Effect.map(path.toFileUrl(folder), ({ href }) => `${href}/`);
  yield* withResolver(yield* url(tree), yield* url(repo));

  return Option.some(copy);
});
