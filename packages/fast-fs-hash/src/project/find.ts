/**
 * A project's root and the files nearest to a path.
 *
 * @module
 * @internal
 */

import { homedir } from "node:os";

import { binding } from "../core/init-native";
import type { FindNearestFileOptions, NearestFile, NearestProjectFiles, ProjectRoot } from "../core/public-types";

// Bound once: no property lookup on `binding` at each call.
const {
  findProjectRoot: nativeFindProjectRoot,
  findProjectRootSync: nativeFindProjectRootSync,
  findNearestProjectFiles: nativeFindNearestProjectFiles,
  findNearestProjectFilesSync: nativeFindNearestProjectFilesSync,
  findNearestFile: nativeFindNearestFile,
  findNearestFileSync: nativeFindNearestFileSync,
} = binding;

/**
 * Walk the parent chain from `startPath` and locate project markers:
 * `.git`, `package.json`, `tsconfig.json`, and `node_modules/`. For each
 * marker the result contains `nearest*` (first hit walking up) and `root*`
 * (last hit, bounded by the enclosing `.git`). Also reports `gitRoot`
 * (innermost, matching `git rev-parse --show-toplevel`) and `gitSuperRoot`
 * (outermost `.git` directory when nested in a submodule or worktree,
 * otherwise `null`).
 *
 * The walk stops at the filesystem root, at the user's home directory (or
 * any ancestor of it), at `stopPath` (same rule — if provided), and at a
 * depth cap of 128 (symlink-loop defense).
 *
 * Tolerant of missing paths and mid-walk stat errors — missing fields are
 * returned as `null` rather than throwing. If `startPath` doesn't exist, the
 * walk begins from its longest existing ancestor.
 *
 * Runs asynchronously on the compute thread pool.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or
 *   any strict ancestor of it), the walk stops without probing.
 */
export async function findProjectRoot(startPath: string, stopPath?: string): Promise<ProjectRoot> {
  return nativeFindProjectRoot(startPath, homedir(), stopPath ?? "");
}

/**
 * Synchronous variant of {@link findProjectRoot}. Blocks the JS thread for
 * the duration of the walk (typically tens of microseconds on a warm
 * filesystem). Recommended for startup-time configuration and build tooling.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or
 *   any strict ancestor of it), the walk stops without probing.
 */
export function findProjectRootSync(startPath: string, stopPath?: string): ProjectRoot {
  return nativeFindProjectRootSync(startPath, homedir(), stopPath ?? "");
}

/**
 * Walk the parent chain from `startPath` and locate the NEAREST occurrence of
 * `package.json`, `tsconfig.json`, and `node_modules/`. The walk exits as soon
 * as all three are found (no `gitRoot` boundary, no `root*` fields). Faster
 * than {@link findProjectRoot} when callers only need the nearest markers.
 *
 * The walk stops at the filesystem root, at the user's home directory (or any
 * ancestor of it), at `stopPath` (same rule — if provided), and at a depth
 * cap of 128. Tolerant of missing paths and stat errors — missing fields are
 * `null` rather than throwing.
 *
 * Runs asynchronously on the compute thread pool.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or any
 *   strict ancestor of it), the walk stops without probing.
 */
export async function findNearestProjectFiles(startPath: string, stopPath?: string): Promise<NearestProjectFiles> {
  return nativeFindNearestProjectFiles(startPath, homedir(), stopPath ?? "");
}

/**
 * Synchronous variant of {@link findNearestProjectFiles}. Blocks the JS thread
 * for the duration of the walk (typically a few microseconds with early-exit
 * on a warm filesystem). Recommended for startup-time configuration.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or any
 *   strict ancestor of it), the walk stops without probing.
 */
export function findNearestProjectFilesSync(startPath: string, stopPath?: string): NearestProjectFiles {
  return nativeFindNearestProjectFilesSync(startPath, homedir(), stopPath ?? "");
}

/** Normalize `names` into the array the native binding expects (only allocates for the single-name form). */
function nearestNames(names: string | readonly string[]): readonly string[] {
  return typeof names === "string" ? [names] : names;
}

/**
 * Walk up the parent chain from `startPath` and return the first of `names`
 * found — the "look for a config file in this directory, then its parent, then
 * its parent…" pattern, without the `ENOENT`-throwing `readFileSync` loop it is
 * usually written as.
 *
 * Cheaper than {@link findNearestProjectFiles} when you want one marker: that
 * probes `package.json` **and** `tsconfig.json` **and** `node_modules/` at every
 * level, so asking for a single name does roughly a third of the `stat` calls.
 *
 * Pass `read: true` to get the file's bytes from the same walk instead of
 * re-opening a path the walker already had in hand. Files above 64 MiB are not
 * read (`path` set, `content` null) — this is for config files.
 *
 * Names are probed **in order within each directory**, so a nearer directory
 * always wins, and `["tsconfig.build.json", "tsconfig.json"]` prefers the former
 * when both sit side by side. Only regular files match, so a directory named
 * `package.json` can't shadow a real one further up.
 *
 * The walk stops at the filesystem root, at the user's home directory (or any
 * ancestor of it), at `options.stopPath` (same rule), and at a depth cap of 128.
 * Tolerant of missing paths and stat errors — a miss is `{ path: null }`, never
 * a throw. If `startPath` doesn't exist, the walk begins at its longest existing
 * ancestor.
 *
 * Runs asynchronously on the compute thread pool.
 *
 * @example
 * ```ts
 * const { path, content } = await findNearestFile(dir, "package.json", { read: true });
 * const pkg = content ? JSON.parse(content.toString("utf8")) : undefined;
 * ```
 *
 * @param startPath Starting path — may be a file or a directory.
 * @param names File name(s) to look for at each level, in priority order.
 * @param options Stop boundary and whether to read the match.
 */
export async function findNearestFile(
  startPath: string,
  names: string | readonly string[],
  options?: FindNearestFileOptions,
): Promise<NearestFile> {
  return nativeFindNearestFile(startPath, nearestNames(names), homedir(), options?.stopPath ?? "", !!options?.read);
}

/**
 * Synchronous variant of {@link findNearestFile}. Blocks the JS thread for the
 * walk (and the read, if requested) — typically tens of microseconds on a warm
 * filesystem. Recommended for startup-time configuration and build tooling.
 * @param startPath Starting path — may be a file or a directory.
 * @param names File name(s) to look for at each level, in priority order.
 * @param options Stop boundary and whether to read the match.
 */
export function findNearestFileSync(
  startPath: string,
  names: string | readonly string[],
  options?: FindNearestFileOptions,
): NearestFile {
  return nativeFindNearestFileSync(startPath, nearestNames(names), homedir(), options?.stopPath ?? "", !!options?.read);
}
