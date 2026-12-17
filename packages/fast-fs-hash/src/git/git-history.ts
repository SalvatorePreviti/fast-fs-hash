/**
 * Revisions, objects, trees and history without a git process. Each call reads the repository again and gives `null`
 * where git fails or only git can tell: where gitRefs does, where objects are replaced (unless `GIT_NO_REPLACE_OBJECTS`
 * is set) or commits grafted, and where an object does not read.
 *
 * @module
 */

import type { NativeGitHistoryArgs } from "../core/init-native";
import { binding } from "../core/init-native";
import type { GitRef, GitRefListOptions, GitRefsOptions } from "./git-refs";
import { DEFAULT_PREFIX, refListOf, repositoryArgs } from "./git-refs";

const {
  gitResolve: nativeGitResolve,
  gitResolveSync: nativeGitResolveSync,
  gitRead: nativeGitRead,
  gitReadSync: nativeGitReadSync,
  gitTree: nativeGitTree,
  gitTreeSync: nativeGitTreeSync,
  gitMergeBases: nativeGitMergeBases,
  gitMergeBasesSync: nativeGitMergeBasesSync,
  gitIsAncestor: nativeGitIsAncestor,
  gitIsAncestorSync: nativeGitIsAncestorSync,
  gitAheadBehind: nativeGitAheadBehind,
  gitAheadBehindSync: nativeGitAheadBehindSync,
  gitLog: nativeGitLog,
  gitLogSync: nativeGitLogSync,
  gitRefsMerged: nativeGitRefsMerged,
  gitRefsMergedSync: nativeGitRefsMergedSync,
} = binding;

/** Where the repository is, as for {@link gitRefs}; env's `GIT_OBJECT_DIRECTORY` (an absolute path),
 *  `GIT_ALTERNATE_OBJECT_DIRECTORIES` and `GIT_NO_REPLACE_OBJECTS` are followed too. */
export type GitHistoryOptions = GitRefsOptions;

export interface GitObject {
  readonly id: string;
  readonly type: "commit" | "tree" | "blob" | "tag";
  /** As git stores it. Objects read in one call share their memory. */
  readonly data: Buffer;
}

export interface GitTreeListOptions extends GitHistoryOptions {
  /** The files and submodules of every folder below, in place of the folders. Default: `false`. */
  recursive?: boolean | undefined;
  /** Only what has one of these names from the top: a folder's own entry (or, `recursive`, what is in it), with a `/`
   *  at its end the entries in it. Default: all. */
  folders?: readonly string[] | undefined;
}

export interface GitAheadBehind {
  /** The commits `left` leads to and `right` does not. */
  readonly ahead: number;
  /** Those `right` leads to and `left` does not. */
  readonly behind: number;
}

export interface GitLogOptions extends GitHistoryOptions {
  /** Where to start. Default: `HEAD`. */
  from?: string | readonly string[] | undefined;
  /** Leave out the commits these lead to, through every parent. */
  not?: string | readonly string[] | undefined;
  /** Follow the first parent of a merge alone. Default: `false`. */
  firstParent?: boolean | undefined;
  /** The most commits to give. Default: no end. */
  limit?: number | undefined;
  /** Only commits whose message holds this text, each letter as written. A line end parts texts of which one is enough,
   *  as for git. */
  message?: string | undefined;
}

export interface GitRefsMergedOptions extends GitRefListOptions {
  /** The revision whose history holds the refs' commits. */
  mergedInto: string;
}

/** Variables that make git read other objects, or other parents of a commit, than the repository's. */
const ELSEWHERE = ["GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"];

function historyArgs(options: GitHistoryOptions | undefined): NativeGitHistoryArgs | null {
  const env = options?.env ?? process.env;
  const args = repositoryArgs(options, env);
  const objects = env.GIT_OBJECT_DIRECTORY;
  return args === null || objects === "" || ELSEWHERE.some((name) => env[name] !== undefined)
    ? null
    : [...args, objects, env.GIT_ALTERNATE_OBJECT_DIRECTORIES, env.GIT_NO_REPLACE_OBJECTS === undefined];
}

function linesOf(bytes: Buffer | null): string[] | null {
  return bytes?.toString("latin1").split("\n").slice(0, -1) ?? null;
}

/** Of a line of gitResolve or gitRead without an object. */
const nothingOf = (line: string) => (line === "" ? null : undefined);

function idsOf(bytes: Buffer | null): (string | null | undefined)[] | null {
  return linesOf(bytes)?.map((line) => (line.length > 1 ? line : nothingOf(line))) ?? null;
}

function objectsOf(bytes: Buffer | null): (GitObject | null | undefined)[] | null {
  if (bytes === null) {
    return null;
  }
  const objects: (GitObject | null | undefined)[] = [];
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(10, at);
    const line = bytes.toString("latin1", at, end);
    at = end + 1;
    if (line.length < 2) {
      objects.push(nothingOf(line));
      continue;
    }
    const [id, type, size] = line.split(" ") as [string, GitObject["type"], string];
    objects.push({ id, type, data: bytes.subarray(at, at + Number(size)) });
    at += Number(size) + 1;
  }
  return objects;
}

function aheadBehindOf(bytes: Buffer | null): GitAheadBehind | null {
  const numbers = bytes?.toString("latin1").split(" ").map(Number);
  return numbers === undefined ? null : { ahead: numbers[0]!, behind: numbers[1]! };
}

const isOf = (bytes: Buffer | null): boolean | null => bytes && bytes[0] === 49;

const listOf = (value: string | readonly string[] | undefined): readonly string[] =>
  typeof value === "string" ? [value] : (value ?? []);

type LogArgs = [readonly string[], readonly string[], boolean, number | undefined, string | undefined];

function logArgs(options: GitLogOptions | undefined): LogArgs {
  const limit = options?.limit;
  return [
    listOf(options?.from ?? "HEAD"),
    listOf(options?.not),
    options?.firstParent ?? false,
    limit === undefined ? undefined : Math.min(0xffffffff, Math.max(0, Math.trunc(limit) || 0)),
    options?.message,
  ];
}

/**
 * The id `git rev-parse --verify` tells for each of `revisions`. Runs on the native thread pool.
 * @returns For each one its id; `null`: there is none; `undefined`: only git can tell, as for `@{1}`, `:/text`,
 *   `HEAD:./a` or a short id of several objects. Or `null` for the whole.
 */
export async function gitResolve(
  revisions: readonly string[],
  options?: GitHistoryOptions,
): Promise<(string | null | undefined)[] | null> {
  const args = historyArgs(options);
  return args && idsOf(await nativeGitResolve(...args, revisions));
}

/** Synchronous variant of {@link gitResolve}: blocks the JS thread for the reads. */
export function gitResolveSync(
  revisions: readonly string[],
  options?: GitHistoryOptions,
): (string | null | undefined)[] | null {
  const args = historyArgs(options);
  return args && idsOf(nativeGitResolveSync(...args, revisions));
}

/**
 * The object each of `revisions` names, as {@link gitResolve} reads them. Runs on the native thread pool.
 * @returns For each one its object; `null`: there is none; `undefined`: only git can tell, or it does not read, is over
 *   512 MiB or comes after 512 MiB in all. Or `null` for the whole.
 */
export async function gitRead(
  revisions: readonly string[],
  options?: GitHistoryOptions,
): Promise<(GitObject | null | undefined)[] | null> {
  const args = historyArgs(options);
  return args && objectsOf(await nativeGitRead(...args, revisions));
}

/** Synchronous variant of {@link gitRead}: blocks the JS thread for the reads. */
export function gitReadSync(
  revisions: readonly string[],
  options?: GitHistoryOptions,
): (GitObject | null | undefined)[] | null {
  const args = historyArgs(options);
  return args && objectsOf(nativeGitReadSync(...args, revisions));
}

/**
 * The entries of the tree `revision` is or leads to, byte for byte as `git ls-tree --full-tree -z` prints them
 * (`<mode> <type> <id>\t<path>\0`). Runs on the native thread pool.
 * @returns The records, or `null`, as for a revision that leads to no tree.
 */
export async function gitTree(revision: string, options?: GitTreeListOptions): Promise<Buffer | null> {
  const args = historyArgs(options);
  return args && nativeGitTree(...args, revision, options?.recursive ?? false, options?.folders);
}

/** Synchronous variant of {@link gitTree}: blocks the JS thread for the reads. */
export function gitTreeSync(revision: string, options?: GitTreeListOptions): Buffer | null {
  const args = historyArgs(options);
  return args && nativeGitTreeSync(...args, revision, options?.recursive ?? false, options?.folders);
}

/**
 * The best common ancestors of two commits, as `git merge-base --all` tells them: the newest first, none where the two
 * share no history. Runs on the native thread pool.
 * @returns Their ids, or `null`, as for a revision that leads to no commit.
 */
export async function gitMergeBases(
  left: string,
  right: string,
  options?: GitHistoryOptions,
): Promise<string[] | null> {
  const args = historyArgs(options);
  return args && linesOf(await nativeGitMergeBases(...args, left, right));
}

/** Synchronous variant of {@link gitMergeBases}: blocks the JS thread for the reads. */
export function gitMergeBasesSync(left: string, right: string, options?: GitHistoryOptions): string[] | null {
  const args = historyArgs(options);
  return args && linesOf(nativeGitMergeBasesSync(...args, left, right));
}

/**
 * Whether `ancestor` is `commit` or one it descends from, as `git merge-base --is-ancestor` tells it. Runs on the native
 * thread pool.
 * @returns `null` also for a revision that leads to no commit.
 */
export async function gitIsAncestor(
  ancestor: string,
  commit: string,
  options?: GitHistoryOptions,
): Promise<boolean | null> {
  const args = historyArgs(options);
  return args && isOf(await nativeGitIsAncestor(...args, ancestor, commit));
}

/** Synchronous variant of {@link gitIsAncestor}: blocks the JS thread for the reads. */
export function gitIsAncestorSync(ancestor: string, commit: string, options?: GitHistoryOptions): boolean | null {
  const args = historyArgs(options);
  return args && isOf(nativeGitIsAncestorSync(...args, ancestor, commit));
}

/**
 * How many commits each of two has that the other has not, as `git rev-list --left-right --count left...right` counts
 * them, exact too where a commit is dated before its parents. Without a commit-graph the whole history is read. Runs on
 * the native thread pool.
 */
export async function gitAheadBehind(
  left: string,
  right: string,
  options?: GitHistoryOptions,
): Promise<GitAheadBehind | null> {
  const args = historyArgs(options);
  return args && aheadBehindOf(await nativeGitAheadBehind(...args, left, right));
}

/** Synchronous variant of {@link gitAheadBehind}: blocks the JS thread for the reads. */
export function gitAheadBehindSync(left: string, right: string, options?: GitHistoryOptions): GitAheadBehind | null {
  const args = historyArgs(options);
  return args && aheadBehindOf(nativeGitAheadBehindSync(...args, left, right));
}

/**
 * The ids of the commits `git log` shows, in its order: the newest first, as their committers' clocks tell. With `not`,
 * exact as {@link gitAheadBehind} is, and at its cost. Runs on the native thread pool.
 *
 * `null` also where a revision names nothing, and with `message` at a commit whose message is in an encoding other than
 * UTF-8 and ISO-8859-1. Git's `i18n.logOutputEncoding`, `log.*` and `grep.*` config is not read.
 */
export async function gitLog(options?: GitLogOptions): Promise<string[] | null> {
  const args = historyArgs(options);
  return args && linesOf(await nativeGitLog(...args, ...logArgs(options)));
}

/** Synchronous variant of {@link gitLog}: blocks the JS thread for the reads. */
export function gitLogSync(options?: GitLogOptions): string[] | null {
  const args = historyArgs(options);
  return args && linesOf(nativeGitLogSync(...args, ...logArgs(options)));
}

/**
 * The refs of {@link gitRefList} whose commit is in the history of `options.mergedInto`, as
 * `git for-each-ref --merged` lists them. Runs on the native thread pool.
 * @returns The refs, or `null`, as where `mergedInto` leads to no commit.
 */
export async function gitRefsMerged(options: GitRefsMergedOptions): Promise<GitRef[] | null> {
  const args = historyArgs(options);
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  return args && refListOf((await nativeGitRefsMerged(...args, prefix, options.mergedInto))?.toString() ?? null);
}

/** Synchronous variant of {@link gitRefsMerged}: blocks the JS thread for the reads. */
export function gitRefsMergedSync(options: GitRefsMergedOptions): GitRef[] | null {
  const args = historyArgs(options);
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  return args && refListOf(nativeGitRefsMergedSync(...args, prefix, options.mergedInto)?.toString() ?? null);
}
