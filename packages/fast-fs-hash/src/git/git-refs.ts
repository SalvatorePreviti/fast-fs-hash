/**
 * A repository's refs and work trees read without a git process.
 *
 * @module
 */

import type { NativeGitRepositoryArgs } from "../core/init-native";
import { binding } from "../core/init-native";
import { envConfigDecides, gitEnv, rootOf } from "../watch/Watcher";

const {
  gitRefs: nativeGitRefs,
  gitRefsSync: nativeGitRefsSync,
  gitRefList: nativeGitRefList,
  gitRefListSync: nativeGitRefListSync,
  gitWorktrees: nativeGitWorktrees,
  gitWorktreesSync: nativeGitWorktreesSync,
} = binding;

/** Options for {@link gitRefs} and {@link gitWorktrees}, and their Sync variants. */
export interface GitRefsOptions {
  /** A folder of the repository: in a work tree, in a git directory or a bare one. Default: the working directory. */
  root?: string | undefined;
  /** The environment git would run with: `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_CEILING_DIRECTORIES` and
   *  `GIT_DISCOVERY_ACROSS_FILESYSTEM` say where the repository is. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Options for {@link gitRefList} / {@link gitRefListSync}. */
export interface GitRefListOptions extends GitRefsOptions {
  /** The refs to list: this one and those below it, or with a `/` at its end those below it alone. A literal name, with
   *  no pattern. Default: `"refs/"`, all of them. */
  prefix?: string | undefined;
}

/** A ref of a repository. */
export interface GitRef {
  /** The whole name: `HEAD`, `refs/heads/main`. */
  readonly name: string;
  /** The object it names, 40 or 64 hex digits: of an annotated tag the tag itself. `null`: it is symbolic and the ref
   *  it leads to does not exist, as `HEAD` on a branch with no commit. */
  readonly oid: string | null;
  /** The ref a symbolic one leads to in the end: of `HEAD`, the branch checked out. `null`: it holds its object itself,
   *  as a detached `HEAD`. */
  readonly target: string | null;
}

/** A work tree of a repository, as `git worktree list --porcelain` tells it. */
export interface GitWorktree {
  /** Its top folder, or a bare repository's own, as git prints it: `/`-separated on Windows too. */
  readonly path: string;
  /** The commit checked out; `null`: none yet, a bare repository, or a `HEAD` that cannot be read. */
  readonly head: string | null;
  /** The whole name of the branch checked out; `null`: detached, bare, or a `HEAD` that cannot be read. */
  readonly branch: string | null;
  readonly bare: boolean;
  readonly detached: boolean;
  /** Why it is locked, empty when no reason was given; `null`: it is not. */
  readonly locked: string | null;
  /** Its folder is gone and it is not locked: `git worktree prune` would forget it. */
  readonly prunable: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/** null where env names how the refs are stored. */
export function repositoryArgs(options: GitRefsOptions | undefined, env: Env): NativeGitRepositoryArgs | null {
  const root = rootOf(options);
  return env.GIT_REFERENCE_BACKEND === undefined
    ? [root, env.GIT_DIR, env.GIT_COMMON_DIR, env.GIT_CEILING_DIRECTORIES, env.GIT_DISCOVERY_ACROSS_FILESYSTEM]
    : null;
}

/** The ref of one native line, not empty. */
function refOf(line: string): GitRef {
  const name = line.indexOf(" ") + 1;
  const target = line.indexOf(" ", name);
  return {
    name: target < 0 ? line.slice(name) : line.slice(name, target),
    oid: name === 1 ? null : line.slice(0, name - 1),
    target: target < 0 ? null : line.slice(target + 1),
  };
}

function refsOf(text: string | null): (GitRef | null)[] | null {
  return (
    text
      ?.split("\n")
      .slice(0, -1)
      .map((line) => (line === "" ? null : refOf(line))) ?? null
  );
}

export function refListOf(text: string | null): GitRef[] | null {
  return text?.split("\n").slice(0, -1).map(refOf) ?? null;
}

export const DEFAULT_PREFIX = "refs/";
const WORKTREE_FIELDS = 5;

function worktreesOf(text: string | null): GitWorktree[] | null {
  if (text === null) {
    return null;
  }
  const fields = text.split("\0");
  const trees: GitWorktree[] = [];
  for (let i = 0; i + WORKTREE_FIELDS <= fields.length; i += WORKTREE_FIELDS) {
    const marks = fields[i + 3]!;
    trees.push({
      path: fields[i]!,
      head: fields[i + 1] || null,
      branch: fields[i + 2] || null,
      bare: marks.includes("b"),
      detached: marks.includes("d"),
      locked: marks.includes("l") ? fields[i + 4]! : null,
      prunable: marks.includes("p"),
    });
  }
  return trees;
}

/**
 * The ref each of `names` means to git, read without a git process from the repository `options.root` is in: loose
 * and packed refs or a reftable, of the main work tree, a linked one, a submodule or a bare repository. Nothing is
 * kept between calls. Runs on the native thread pool.
 *
 * A name is looked up as `git rev-parse` does: itself (`HEAD`, `ORIG_HEAD`, `worktrees/NAME/HEAD`), then below
 * `refs/`, `refs/tags/`, `refs/heads/` and `refs/remotes/`, then a remote's `HEAD`; `@` is `HEAD`. A name that starts
 * with `refs/` is that ref alone. A symbolic ref that leads to none (`HEAD` of a new repository) is given, its `oid`
 * `null`, where no other answers.
 *
 * A ref is `null` where there is none: also for an object id, an expression (`main~2`, `v1^{commit}`), a name git
 * refuses, a ref that holds no object id, or one behind more than four symbolic refs. The object itself is not looked
 * for.
 *
 * The whole answer is `null` where git would fail or only git can tell:
 * - `root` is no folder or in no repository, its `.git` file leads to none, or `GIT_DIR` names none;
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`, a
 *   `refStorage` with a path), its own config file cannot be parsed, or `GIT_REFERENCE_BACKEND` is set;
 * - `packed-refs` or a reftable is damaged, or a file cannot be read;
 * - a name is not valid UTF-8, which a string cannot hold.
 *
 * Of git's config only the repository's own file is read, for its syntax, its format and `core.bare`: what else git
 * fails on there, in an included file or in the user's config changes no answer. On macOS `core.precomposeUnicode` is
 * taken from that file too, where git writes it. The repository is read even where git refuses it for its owner
 * (`safe.directory`) or for being bare (`safe.bareRepository`).
 *
 * @example
 * ```ts
 * const [head, main] = (await gitRefs(["HEAD", "main"], { root: "/repo" })) ?? [];
 * const branch = head?.target; // "refs/heads/main"; null: detached
 * const born = head?.oid != null; // false: no commit yet
 * ```
 * @returns A ref or `null` for each name, in their order, or `null`.
 */
export async function gitRefs(names: readonly string[], options?: GitRefsOptions): Promise<(GitRef | null)[] | null> {
  const args = repositoryArgs(options, options?.env ?? process.env);
  return args && refsOf(await nativeGitRefs(...args, names));
}

/**
 * Synchronous variant of {@link gitRefs}: blocks the JS thread for the reads.
 * @returns A ref or `null` for each name, or `null` where git would fail or only git can tell.
 */
export function gitRefsSync(names: readonly string[], options?: GitRefsOptions): (GitRef | null)[] | null {
  const args = repositoryArgs(options, options?.env ?? process.env);
  return args && refsOf(nativeGitRefsSync(...args, names));
}

/**
 * The refs at and below `options.prefix` as `git for-each-ref` lists them, in the byte order of their names, read
 * without a git process. Left out, as git does: a ref that holds no object id or a name git refuses, and a symbolic
 * one that leads to none. `HEAD` is not among them. A linked work tree sees its own `refs/bisect`, `refs/worktree`
 * and `refs/rewritten`. Runs on the native thread pool.
 *
 * @example
 * ```ts
 * const branches = await gitRefList({ root: "/repo", prefix: "refs/heads/" });
 * ```
 * @returns The refs, none where nothing matches, or `null` as {@link gitRefs}.
 */
export async function gitRefList(options?: GitRefListOptions): Promise<GitRef[] | null> {
  const args = repositoryArgs(options, options?.env ?? process.env);
  return args && refListOf(await nativeGitRefList(...args, options?.prefix ?? DEFAULT_PREFIX));
}

/**
 * Synchronous variant of {@link gitRefList}: blocks the JS thread for the reads.
 * @returns The refs, or `null` as {@link gitRefs}.
 */
export function gitRefListSync(options?: GitRefListOptions): GitRef[] | null {
  const args = repositoryArgs(options, options?.env ?? process.env);
  return args && refListOf(nativeGitRefListSync(...args, options?.prefix ?? DEFAULT_PREFIX));
}

/**
 * The work trees of the repository `options.root` is in, as `git worktree list --porcelain` tells them and in its
 * order, the main one (or the bare repository) first, read without a git process. Runs on the native thread pool.
 *
 * `null` as {@link gitRefs}, and where the order of two paths that differ in case hangs on a `core.ignoreCase` the
 * environment may set (`GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`): for that order alone every config file is read,
 * and one git fails on changes no answer.
 *
 * @example
 * ```ts
 * const trees = await gitWorktrees({ root: "/repo" });
 * const free = trees?.filter((tree) => tree.detached && tree.locked === null);
 * ```
 * @returns The work trees, or `null` where git would fail or only git can tell.
 */
export async function gitWorktrees(options?: GitRefsOptions): Promise<GitWorktree[] | null> {
  const env = options?.env ?? process.env;
  const args = repositoryArgs(options, env);
  return args && worktreesOf(await nativeGitWorktrees(...args, gitEnv(env), envConfigDecides(env)));
}

/**
 * Synchronous variant of {@link gitWorktrees}: blocks the JS thread for the reads.
 * @returns The work trees, or `null` where git would fail or only git can tell.
 */
export function gitWorktreesSync(options?: GitRefsOptions): GitWorktree[] | null {
  const env = options?.env ?? process.env;
  const args = repositoryArgs(options, env);
  return args && worktreesOf(nativeGitWorktreesSync(...args, gitEnv(env), envConfigDecides(env)));
}
