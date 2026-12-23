/**
 * A git repository read without a git process.
 *
 * @module
 */

import { constants } from "node:buffer";
import { inspect } from "node:util";

import type {
  NativeGitChangesArgs,
  NativeGitConfigFiles,
  NativeGitDiffArgs,
  NativeGitDiffRecords,
  NativeGitInfo,
  NativeGitLog,
  NativeGitMergeTree,
  NativeGitRepository,
  NativeGitRepositoryEnv,
  NativeGitShortIdArgs,
  NativeGitRevisions,
  NativeGitSearchArgs,
  NativeGitTrackedArgs,
  NativeGitTree,
  NativeGitUntrackedArgs,
  NativeGitWriteFailure,
  NativeGitWriteIndex,
  NativeGitWriteObjects,
} from "../core/init-native";
import { binding } from "../core/init-native";
import { posixPaths, refusePath, rootOf, toAbsPosix } from "../core/utils";
import type { GitVariables } from "./git-env";
import { gitRepositoryEnv, programEnv } from "./git-env";
import {
  diffRecordsOf,
  linesOf,
  LOG_FIELDS,
  logRecordsOf,
  refListOf,
  refsOf,
  searchLinesOf,
  worktreesOf,
} from "./git-records";
import type {
  GitAheadBehind,
  GitChangesOptions,
  GitConfigEntry,
  GitConfigOptions,
  GitDiffAlgorithm,
  GitDiffFormat,
  GitDiffIgnoreSubmodules,
  GitDiffOptions,
  GitDiffRecords,
  GitDiffRecordsOptions,
  GitFileStatus,
  GitLogOptions,
  GitLogField,
  GitLogRecordOf,
  GitLogRecordsOptions,
  GitMergedTree,
  GitMergeTreeOptions,
  GitNewIndexEntry,
  GitNewObject,
  GitObject,
  GitRef,
  GitRefListOptions,
  GitRepositoryInfo,
  GitRepositoryOptions,
  GitShortIdOptions,
  GitStatusOptions,
  GitSearchLine,
  GitSearchLinesOptions,
  GitSearchOptions,
  GitTrackedOptions,
  GitTreeOptions,
  GitIgnoreSubmodules,
  GitUntrackedMode,
  GitUntrackedOptions,
  GitWorktree,
  GitWriteObjectsOptions,
} from "./git-types";

const {
  gitRepositoryCreate,
  gitRepositoryDamagedError,
  gitRepositoryDispose,
  gitRepositoryPrograms,
  gitAheadBehind,
  gitAheadBehindSync,
  gitAttribute,
  gitAttributeSync,
  gitBlobIds,
  gitBlobIdsSync,
  gitChanges,
  gitChangesSync,
  gitConfig,
  gitConfigSync,
  gitDiff,
  gitDiffRecords,
  gitDiffRecordsSync,
  gitDiffSync,
  gitIgnored,
  gitIgnoredSync,
  gitInfo,
  gitInfoSync,
  gitIsAncestor,
  gitIsAncestorSync,
  gitLog,
  gitLogSync,
  gitMergeBases,
  gitMergeBasesSync,
  gitMergedInto,
  gitMergedIntoSync,
  gitMergeTree,
  gitMergeTreeSync,
  gitRead,
  gitReadSync,
  gitRefList,
  gitRefListSync,
  gitRefs,
  gitRefsContaining,
  gitRefsContainingSync,
  gitRefsSync,
  gitResolve,
  gitResolveSync,
  gitShortIds,
  gitShortIdsSync,
  gitStatus,
  gitStatusSync,
  gitSearch,
  gitSearchSync,
  gitTracked,
  gitTrackedSync,
  gitTree,
  gitTreeSync,
  gitUntracked,
  gitUntrackedSync,
  gitWorktrees,
  gitWorktreesSync,
  gitWriteObjects,
  gitWriteObjectsSync,
  gitWriteIndex,
  gitWriteIndexSync,
  gitReset,
  gitResetSync,
} = binding;

/** GitFileStatus by the native status code. */
const GIT_STATUS_NAMES: readonly GitFileStatus[] = [
  "clean",
  "modified",
  "added",
  "deleted",
  "untracked",
  "unmerged",
  "unknown",
  "tracked",
  "ignored",
  "absent",
];

type NativeGitAnswer = string | Buffer | NativeGitDiffRecords | NativeGitWriteFailure | null;

/** Whether a call's answer is a handle to ask again on (GitRepository's #ask), not the answer itself. */
function isHandle(answer: NativeGitAnswer | NativeGitRepository): answer is NativeGitRepository {
  return answer !== null && typeof answer === "object" && !Buffer.isBuffer(answer) && !Array.isArray(answer);
}

/** GitDiffFormat by the native format code. */
const GIT_DIFF_FORMATS: readonly GitDiffFormat[] = [
  "raw",
  "name-only",
  "name-status",
  "numstat",
  "raw-numstat",
  "hunks",
  "patch",
];

/** The formats of diffRecords() alone, without the text and with it. */
const NATIVE_RECORDS = 7;
const NATIVE_RECORDS_TEXT = 8;

/** GitUntrackedMode by the native code. */
const GIT_UNTRACKED_MODES: readonly GitUntrackedMode[] = ["no", "normal", "all"];

const GIT_IGNORE_SUBMODULES: readonly GitIgnoreSubmodules[] = ["none", "untracked", "dirty"];
const GIT_DIFF_ALGORITHMS: readonly GitDiffAlgorithm[] = ["myers", "minimal", "patience", "histogram"];
const GIT_DIFF_IGNORE_SUBMODULES: readonly GitDiffIgnoreSubmodules[] = [...GIT_IGNORE_SUBMODULES, "all"];

const DEFAULT_PREFIX = "refs/";

function infoOf(info: NativeGitInfo | null): GitRepositoryInfo | null {
  if (info === null) {
    return null;
  }
  const { top, gitDir, commonDir, bare, sha256 } = info;
  return { top, gitDir, commonDir, bare, objectFormat: sha256 ? "sha256" : "sha1" };
}

function statusesOf(codes: string): GitFileStatus[] {
  const statuses: GitFileStatus[] = [];
  for (let i = 0; i < codes.length; ++i) {
    statuses.push(GIT_STATUS_NAMES[codes.charCodeAt(i)]!);
  }
  return statuses;
}

/** GIT_IGNORED_* codes: no, yes, unknown. */
function ignoredOf(codes: string): (boolean | null)[] {
  const ignored: (boolean | null)[] = [];
  for (let i = 0; i < codes.length; ++i) {
    const code = codes.charCodeAt(i);
    ignored.push(code === 2 ? null : code === 1);
  }
  return ignored;
}

/** Of a line of resolve() or read() without an object. */
const nothingOf = (line: string) => (line === "" ? null : undefined);

function idsOf(bytes: Buffer | null): (string | null | undefined)[] | null {
  return linesOf(bytes)?.map((line) => (line.length > 1 ? line : nothingOf(line))) ?? null;
}

function blobIdsOf(bytes: Buffer): (string | null)[] {
  return linesOf(bytes)!.map((line) => line || null);
}

function objectsOf(parts: readonly Buffer[] | null): (GitObject | null | undefined)[] | null {
  if (parts === null) {
    return null;
  }
  const objects: (GitObject | null | undefined)[] = [];
  let taken = 0;
  let bytes = parts[taken++];
  for (let at = 0; bytes !== undefined;) {
    if (at === bytes.length) {
      bytes = parts[taken++];
      at = 0;
      continue;
    }
    const end = bytes.indexOf(10, at);
    const line = bytes.toString("latin1", at, end);
    at = end + 1;
    if (line.length < 2) {
      objects.push(nothingOf(line));
      continue;
    }
    const [id, type, size, apart] = line.split(" ") as [string, GitObject["type"], string, string?];
    if (apart !== undefined) {
      objects.push({ id, type, data: parts[taken++]! });
      continue;
    }
    objects.push({ id, type, data: bytes.subarray(at, at + Number(size)) });
    at += Number(size) + 1;
  }
  return objects;
}

/** Git's numbers of the object types, by their place. */
const OBJECT_TYPES = ["", "commit", "tree", "blob", "tag"];
const NEW_OBJECT_MAX = 2 ** 30;

/** The answer of a write; throws what kept it from being done. */
function wrote(answer: string | NativeGitWriteFailure | null): string | null {
  if (answer === null || typeof answer === "string") {
    return answer;
  }
  const [code, message] = answer;
  throw code === "" ? new TypeError(message) : Object.assign(new Error(message), { code });
}

function treeId(tree: string): string {
  if (typeof tree !== "string") {
    throw new TypeError("resetWorkTree: expected the id of a tree, a string");
  }
  return tree;
}

/** The ids of `count` objects written; throws what kept them from being so. */
function writtenOf(answer: string | NativeGitWriteFailure | null, count: number): string[] | null {
  const ids = wrote(answer);
  if (ids === null) {
    return null;
  }
  const digits = ids.length / count;
  return Array.from({ length: count }, (_, i) => ids.slice(i * digits, (i + 1) * digits));
}

function mergedTreeOf(answer: string | NativeGitWriteFailure | null): GitMergedTree | null {
  const parts = wrote(answer)?.split("\0");
  return parts === undefined ? null : { tree: parts[0]!, conflicts: parts.slice(1) };
}

function aheadBehindOf(bytes: Buffer | null): GitAheadBehind | null {
  const numbers = bytes?.toString("latin1").split(" ").map(Number);
  return numbers === undefined ? null : { ahead: numbers[0]!, behind: numbers[1]! };
}

const isOf = (bytes: Buffer | null): boolean | null => bytes && bytes[0] === 49;

/** A revision or a list of them as a list of its own, each element read once and checked: one of another type would
 *  stand for none, the whole answer null or empty. */
function revisionsOf(value: string | readonly string[]): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(GIT_REVISION_REFUSAL);
  }
  const revisions: string[] = [];
  for (let i = 0; i < value.length; ++i) {
    const revision: unknown = value[i];
    if (typeof revision !== "string") {
      throw new TypeError(GIT_REVISION_REFUSAL);
    }
    revisions.push(revision);
  }
  return revisions;
}

/** The methods of one search: the first names files, the others give lines. */
type SearchMethod = "search" | "searchLines" | "searchLineRecords";

const GIT_REVISION_REFUSAL = "git: a revision must be a string";

/** The sum of LOG_FIELDS `options` ask for: a wrong one would silently be left out. */
function logFieldsOf(options: GitLogRecordsOptions<GitLogField> | undefined): number {
  const given: unknown = options?.fields ?? ["files"];
  let sum = 0;
  for (let i = 0, count = Array.isArray(given) ? given.length : 1; i < count; ++i) {
    const field: unknown = Array.isArray(given) ? given[i] : undefined;
    if (typeof field !== "string" || !Object.hasOwn(LOG_FIELDS, field)) {
      throw new TypeError(`logRecords: fields must be an array of ${Object.keys(LOG_FIELDS).join(", ")}`);
    }
    sum |= LOG_FIELDS[field as GitLogField];
  }
  return sum;
}

/** The least digits of a short id, 0 for `core.abbrev`'s. */
function digitsOf(options: GitShortIdOptions | undefined): number {
  const length = options?.length;
  return length === undefined ? 0 : Math.min(64, Math.max(4, Math.trunc(length) || 0));
}

/** An end that makes a path a folder's: `/`, or `.` or `..` as its last part. */
const FOLDER_END = posixPaths ? /(?:\/|(?:^|\/)\.\.?)$/ : /(?:[\\/]|(?:^|[\\/])\.\.?)$/;

/** A path asked about, a folder's by its end with a `/` there; which folder on its way is the work tree's top is told
 *  natively (GitAskedPaths). */
function askedPath(path: string): string {
  const last = path.at(-1);
  const asksFolder = (last === "/" || last === "." || last === "\\") && FOLDER_END.test(path);
  return asksFolder ? `${toAbsPosix(path)}/` : toAbsPosix(path);
}

/** `options[key]` of a `method`'s: a wrong type would silently stand for 0, or for the default. */
function numberOf<Key extends string>(
  method: string,
  options: { readonly [K in Key]?: number | undefined } | undefined,
  key: Key,
): number | undefined {
  const given = options?.[key] ?? undefined;
  if (given !== undefined && (typeof given !== "number" || Number.isNaN(given))) {
    throw new TypeError(`${method}: ${key} must be a number`);
  }
  return given;
}

/** `options.srcPrefix` or `options.dstPrefix`, `by` where it is left out: git's own ends at a NUL, and
 *  at a slash in front git tells each file as added or deleted. */
function patchPrefix(
  method: DiffMethod,
  options: GitDiffOptions | undefined,
  key: "srcPrefix" | "dstPrefix",
  by: string,
) {
  const given: unknown = options?.[key] ?? by;
  if (typeof given !== "string" || given.includes("\0") || given.startsWith("/")) {
    throw new TypeError(`${method}: ${key} must be a string with no NUL and no slash in front`);
  }
  return given;
}

/** `options.folders`, `options.pathspecs` or the list of `options.untracked`: a wrong type would silently stand for
 *  everything, or for nothing. */
function namesOf<Key extends "folders" | "pathspecs" | "untracked">(
  options: { readonly [K in Key]?: readonly string[] | undefined } | undefined,
  key: Key,
): readonly string[] | undefined {
  refusePath(options, key);
  const given = options?.[key];
  if (given === undefined) {
    return undefined;
  }
  if (!Array.isArray(given)) {
    throw namesRefusal(key);
  }
  // A copy, as an asynchronous method may ask once more when the caller has its array back; by index, as a spread of
  // a list of holes ends the process past what an array holds
  const names: string[] = [];
  for (let i = 0; i < given.length; ++i) {
    const name: unknown = given[i];
    if (typeof name !== "string") {
      throw namesRefusal(key);
    }
    names.push(name);
  }
  return names;
}

function namesRefusal(key: "folders" | "pathspecs" | "untracked"): TypeError {
  return new TypeError(`expected ${key} to be an array of ${key === "pathspecs" ? key : "names"}`);
}

/** The lines of a search's texts, each element read once; throws for none, or for one of another type. */
function textsOf(value: string | readonly string[]): readonly string[] {
  if (typeof value === "string") {
    return value.split("\n");
  }
  const texts: string[] = [];
  for (let i = 0; Array.isArray(value) && i < value.length; ++i) {
    const text: unknown = value[i];
    if (typeof text !== "string") {
      throw new TypeError("search: a text must be a string");
    }
    // no spread: a text may have more lines than a call takes arguments
    for (const line of text.split("\n")) {
      texts.push(line);
    }
  }
  if (texts.length === 0) {
    throw new TypeError("search: expected a text, or an array of one or more");
  }
  return texts;
}

/** The two of a method that takes both. */
function askedOf(
  options: Pick<GitTrackedOptions, "folders" | "pathspecs"> | undefined,
): readonly [folders: readonly string[] | undefined, pathspecs: readonly string[] | undefined] {
  const folders = namesOf(options, "folders");
  const pathspecs = namesOf(options, "pathspecs");
  if (folders !== undefined && pathspecs !== undefined) {
    throw new TypeError("expected folders or pathspecs, not both");
  }
  return [folders, pathspecs];
}

function prefixOf(options: GitRefListOptions | undefined): string {
  refusePath(options, "prefix");
  const prefix: unknown = options?.prefix ?? DEFAULT_PREFIX;
  if (typeof prefix !== "string") {
    throw new TypeError("expected prefix to be a string");
  }
  return prefix;
}

function configFilesOf(options: GitConfigOptions | undefined): NativeGitConfigFiles {
  const local = options?.local;
  return local === "worktree" ? 2 : local ? 1 : 0;
}

type DiffMethod = "diff" | "diffRecords";

/** The statuses a `--diff-filter` lists, empty for all. */
function diffFilter(method: DiffMethod, filter: string): string {
  if (!/^[ABCDMRTUX*]*$/i.test(filter)) {
    throw new TypeError(`${method}: no such filter: ${filter}`);
  }
  const without = filter.replace(/[^a-z]/g, "");
  if (without === "") {
    return filter;
  }
  const named = filter.replace(/[a-z]/g, "");
  const left = (named || "ABCDMRTUX").replace(new RegExp(`[${without}]`, "gi"), "");
  // Each named one left out too is no filter to git; every one left out lists nothing, as a lone `*`
  return left || (named ? "" : "*");
}

/**
 * Thrown by a method of {@link GitRepository} (its promise rejected, for the async one) where a file the repository
 * reads (an alternate's too) is not as git wrote it: an object whose file or pack entry is there but does not read, a
 * pack or its `.idx` that does not parse (an object looked for and not found then names the `.idx`), a commit-graph
 * whose commit has a parent outside it, an index that is empty or does not parse, or a split index whose shared file is
 * gone or does not parse; or where, along the chain git follows from what a tree, commit, tag or the index names
 * (nothing on it replaced), an object is gone from a store that holds every object git finds, is of another type than
 * the one before it says (a folder's entry says tree), or is a tree, commit or tag whose bytes do not parse (the
 * package README spells out the rule). Such a repository is damaged; this library gives no answer for it, where
 * git fails or answers in part. Repair it with git (`git fsck` tells what is wrong) and ask again. An object named by
 * its id or a ref that is missing is no damage: the method answers `null` as its doc says, and so does a file that
 * cannot be opened now (a permission, too many open files), an object a partial clone may fetch (a `.promisor` pack,
 * or a promisor remote configured), or one replace refs lead to.
 */
export class GitRepositoryDamagedError extends Error {
  /** `"EDAMAGED"`. */
  public readonly code = "EDAMAGED";
  /**
   * The file that does not read, absolute, `/`-separated: a pack, a loose object's file or an index. It may lie
   * outside the repository: an alternate's object (another repository's), `GIT_OBJECT_DIRECTORY` or `GIT_INDEX_FILE`.
   */
  public readonly path: string;
  /** The id of the object that does not read; `null` where the file is damaged as a whole. */
  public readonly object: string | null;

  public constructor(path: string, object: string | null) {
    super(
      `git repository damaged at ${path}${object === null ? "" : `, object ${object}`}: repair it with git (git fsck)`,
    );
    this.name = "GitRepositoryDamagedError";
    this.path = path;
    this.object = object;
  }
}

gitRepositoryDamagedError(GitRepositoryDamagedError);

/** The native code of `options.format`. */
function diffFormat(options: GitDiffOptions | undefined): number {
  const format = GIT_DIFF_FORMATS.indexOf(options?.format ?? "raw");
  if (format < 0) {
    throw new TypeError(`diff: no such format: ${options?.format}`);
  }
  return format;
}

const REPOSITORY_OPTIONS: readonly string[] = ["root", "env", "revalidate", "filters", "onNull"];

const NATIVE_WORK_TREE = 0;
const NATIVE_INDEX = 1;
const NATIVE_REVISION = 2;
const NATIVE_INDEX_AND_WORK_TREE = 3;

/** The sides of a diff by their native number. */
function diffSide(method: DiffMethod, { from, to, mergeBase, untracked }: GitDiffRecordsOptions): number {
  if (typeof from === "object" && from !== null) {
    if (from.index !== true) {
      throw new TypeError(`${method}: from must be a revision or { index: true }`);
    }
    if ((to ?? undefined) !== undefined || mergeBase || untracked) {
      throw new TypeError(`${method}: from { index: true } takes no to, no mergeBase and no untracked`);
    }
    return NATIVE_INDEX_AND_WORK_TREE;
  }
  if (typeof (from ?? "") !== "string") {
    throw new TypeError(`${method}: from must be a revision or { index: true }`);
  }
  if (typeof to === "string") {
    return NATIVE_REVISION;
  }
  if (to === undefined || to === null) {
    return NATIVE_WORK_TREE;
  }
  if (to.index !== true) {
    throw new TypeError(`${method}: to must be a revision or { index: true }`);
  }
  return NATIVE_INDEX;
}

/**
 * The git repository a folder is in, read without a git process: the one program it may start, and only where
 * {@link GitRepositoryOptions.filters} is `true`, is that of a `filter` attribute, for a file whose content must tell.
 *
 * Each method answers as the git command it names, started in `root`, or `null` where git would fail or only git can
 * tell, never a guess; {@link config} alone lists what it could read where git fails. Nothing is read before the
 * first call; where the repository is, its config and its ignore rules
 * are kept, and read again once a file they came from moved ({@link GitRepositoryOptions.revalidate}), so any number of
 * calls may follow, at once too. What is kept is shared with the other objects on the same `root` and environment, and
 * lives as long as any of them: a long-lived process answering short requests holds one object rather than makes one
 * for each request.
 *
 * Each method runs on the native thread pool; its `Sync` twin answers the same and blocks the JS thread.
 *
 * Every method, {@link config} but where it says otherwise, answers `null` (for a list of paths, each of them `null` or
 * `"unknown"`) where:
 * - `root` is no folder, git finds no repository from there, or the environment names one git refuses;
 * - the repository is another user's and no `safe.directory` names it, or is found by its own folder where
 *   `safe.bareRepository` is `explicit` (git 3's default, not followed): by the config of the system, the user and the
 *   environment, and not where `GIT_DIR` names the repository. {@link config} too, where git lists the user's files;
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`), or
 *   `GIT_REF_STORAGE_FORMAT` (or its older name `GIT_REFERENCE_BACKEND`) names a format of refs git does not know. A
 *   folder of the refs it or `refStorage` names is followed, as git 2.56 does, one `extensions.objectStorage` names
 *   is not, and `GIT_OBJECT_STORAGE_FORMAT` (git 2.98) is not read;
 * - `GIT_COMMON_DIR` is relative and git goes from `root` to another folder as it starts, to the top of the work tree
 *   that holds `root` or to the one whose `.git` it found, and reads it from both;
 * - `core.worktree` leads nowhere: a relative one, from the git directory, to no folder, or an absolute one below a
 *   missing folder. Where only its own folder is missing, as for `GIT_WORK_TREE`, what needs no work tree answers;
 * - the entries `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS` (what `git -c` hands the commands it runs) add to the
 *   config are ones git refuses. Every method follows the others;
 * - git refuses a value of the config, or a boolean of the environment, where the method's command reads it:
 *   `core.fileMode=maybe`, `core.abbrev=2`, a `color.*` that is no color, a `diff.context` below 0 for `log`, a last
 *   `log.date` that is no date format or `format.pretty` that names no format (`pretty.*` followed) for `log`,
 *   `GIT_ATTR_NOSYSTEM=maybe`. `info`, the refs, `worktrees` and the methods on revisions, but for `shortId`,
 *   `shortIds`, `logRecords` with `files`, it or `log` with `message`, `@{upstream}`, `@{push}` and a short id of
 *   several objects that nothing says the type of, judge the repository's own files and the environment's entries
 *   alone, not the user's, the system's nor an included file's: there a value git refuses (`push.default=foo`,
 *   `core.disambiguate=foo`), on which git's commands that open the repository (all but `config`) die, or a line that
 *   does not parse, on which they all die, is unseen and they answer, and a `core.maxTreeDepth` set there does not
 *   limit `tree`, as judging it would read those files on every call; {@link config} with `local` judges included
 *   ones, and not the user's, though git config fails where it does not parse.
 *   {@link isIgnored}, {@link attribute}, {@link tracked}, {@link untracked}, {@link status}, {@link blobIds}, {@link
 *   changes} and {@link diff} answer whatever value is refused, but where an object is replaced, unless it is the last
 *   of a key the answer rests on, or any of `diff.orderFile`: as each method needs them, the keys of ignored files, of
 *   names (`core.ignoreCase`), of objects, of attributes and line ends, of a sparse checkout, of what a stat tells
 *   (`core.fileMode`), and, for `changes` alone, of renames, of untracked files and of `diff.ignoreSubmodules`. `diff`
 *   takes the others whatever it compares, with `diff.submodule`, `diff.autoRefreshIndex`, `core.hooksPath` where a
 *   revision walks (`HEAD~1`), `diff.algorithm`, `diff.indentHeuristic` and `diff.*.binary` for the formats
 *   that count lines. A `filter.*` git refuses counts where git reads it: for
 *   `status`, `changes` and `diff`, at the first file whose content must tell, under that filter or not; for `blobIds`,
 *   at every file. A `core.bigFileThreshold` git refuses counts where git reads it: for `status`, `changes` and `diff`,
 *   where git hashes a file of the work tree (one racy, or whose stat changed for `status` and `changes`), and for
 *   `blobIds`; for `diff`, see there. A `diff.orderFile` git cannot read counts where something changed: for `status`,
 *   at a path with a change; for `changes`, at any change but an untracked file, a submodule's own counting in it. One
 *   whose entry git fails at (`:(optional)` through a file) counts for every tracked path.
 * - a small file the method reads is over 512 MiB: a config file, `commondir`, a work tree's `gitdir` or
 *   `locked`, `info/grafts`, `shallow`, `.gitmodules`, `info/alternates` (then only for an object not found). Git
 *   names no limit for these, nor for a line of `packed-refs` or of a reflog, of which 16 MiB are read. The index and
 *   `packed-refs` are read at any size memory holds. Git's own limits are followed: it refuses a `.git` file over
 *   1 MiB, and passes over a `.gitignore` or `.gitattributes` of 100 MiB or more. `worktrees` is null too where a
 *   work tree's path or lock reason is longer than 2^28 − 16 bytes, V8's longest string on 32 bits.
 *
 * The methods on the work tree (`status`, `blobIds`, `isIgnored`, `untracked`, `changes`, `diff` against it) also
 * where there is none: a bare repository, `root` in the git directory with no `core.worktree` set, or one named where
 * no folder is; {@link attribute} too, but in a bare repository. `core.worktree` and `GIT_WORK_TREE` may put it
 * anywhere, asked from wherever git finds the repository. Asked outside it, they read what a relative path names (the
 * user's files, `GIT_COMMON_DIR`) and how a `gitdir:` include spells the folder as git does, which goes to the top
 * first: the config read there too, but for `untracked` and `diff`, which read it where they start.
 *
 * A path given to `status`, `blobIds`, `attribute` and `isIgnored` may lead to the work tree's top in any way git
 * follows: through a link, in other letters under `core.ignoreCase`, or in another Unicode form under
 * `core.precomposeUnicode`. Through a link beside the work tree to a folder below the top it is outside, as it is to
 * git; a linked folder in the work tree `blobIds` follows, as git does.
 *
 * Replaced objects (`git replace`), grafts and shallow clones are followed as git follows them, also by the config
 * `core.useReplaceRefs` and the variables `GIT_NO_REPLACE_OBJECTS`, `GIT_REPLACE_REF_BASE`, `GIT_GRAFT_FILE` and
 * `GIT_SHALLOW_FILE`; where git fails on one (a replacement that is gone, or a base not ending in `/`), `null` as for
 * an object missing. Where one is replaced, every method that reads objects needs the whole config, the
 * user's and the system's too: `null` where a file of it cannot be read or parsed, git refuses a value of it every
 * command reads, or it has an include only git can follow.
 *
 * Two answers stand where git's differ, each only with a `packed-refs` made or damaged by hand, as judging them would
 * read `packed-refs` on every call: `refs` and the methods on revisions answer a name whose own file is found before
 * `packed-refs` is read (`HEAD`, `refs/heads/main`) where that file is damaged or does not open, while git goes on
 * through its other rules to warn of an ambiguous name, reads it and dies; and they do not find a ref named outside
 * `refs/` that a `packed-refs` claiming to be sorted holds out of order, other than first or last, where git's search
 * may.
 *
 * @example
 * ```ts
 * const repository = new GitRepository({ root: "/repo" });
 * const [a] = await repository.status(["/repo/src/a.ts"]); // "modified"
 * const [head] = (await repository.refs(["HEAD"])) ?? [];
 * ```
 */
export class GitRepository {
  /** The folder asked, absolute, `/`-separated. */
  public readonly root: string;
  readonly #variables: GitVariables | undefined;
  readonly #revalidate: boolean;
  readonly #filters: boolean;
  readonly #onNull: GitRepositoryOptions["onNull"];
  #env: NativeGitRepositoryEnv;
  #native: NativeGitRepository;

  /** @throws TypeError when a path is given in place of the options, or one with no `root` has an option there is not
   *  (`path`), which would silently stand for the working directory. */
  public constructor(options?: GitRepositoryOptions) {
    this.root = rootOf(options, REPOSITORY_OPTIONS);
    this.#variables = options?.env;
    this.#revalidate = options?.revalidate ?? true;
    this.#filters = options?.filters === true;
    this.#onNull = options?.onNull;
    this.#env = gitRepositoryEnv(this.#variables ?? process.env);
    this.#native = this.#create();
  }

  /** Forgets all that was read from the disk, for every GitRepository on the same `root` and environment, which share
   *  it (the `git` on `PATH` and its system files too), and what every GitRepository reading the same objects or work
   *  tree keeps of them, `revalidate: false` ones included; the environment a filter's program gets is each object's
   *  own, read again for this one alone. No
   *  call sees by itself a change of the environment, of the `git` on its `PATH` and that one's system files, of a
   *  link in `GIT_CEILING_DIRECTORIES`, a volume mounted between the work tree's top and `root`, or the owner of a
   *  folder (but, on macOS and Linux, of `root` and a `.git`). Calls under way end on what they have; the memory of
   *  what was read comes back when the last of them ends, at once where none is under way. The ignore rules another
   *  object on the work tree still holds come back as it lets them go: at its next `isIgnored()`, `status()` or
   *  `untracked()` call, or its `dispose()`.
   *  @throws Error "GitRepository is disposed" after {@link dispose}. */
  public clear(): void {
    const env = gitRepositoryEnv(this.#variables ?? process.env);
    if (!gitRepositoryDispose(this.#native, true)) {
      throw new Error("GitRepository is disposed");
    }
    this.#env = env;
    this.#native = this.#create();
  }

  /**
   * Lets go of all that was read: its memory comes back at once rather than when the object is collected, or, where
   * calls are under way, when the last of them ends with its answer. Every call after throws (an async one rejects)
   * `Error("GitRepository is disposed")`. Calling it again does nothing.
   */
  public dispose(): void {
    gitRepositoryDispose(this.#native);
  }

  /** {@link dispose}, for `using`. */
  public [Symbol.dispose](): void {
    this.dispose();
  }

  #create(): NativeGitRepository {
    return gitRepositoryCreate(this.root, this.#env, this.#revalidate, this.#filters, this.#onNull !== undefined);
  }

  /** What `call` answers, asked again where a filter's program must tell a file: few repositories have one, so its
   *  environment, the whole one, is read at the first need. A call that met one with none given answers a handle of
   *  its own on the repository it asked, which the call asked again holds, whatever this object lets go meanwhile. */
  async #ask<A extends unknown[], T extends NativeGitAnswer>(
    call: (native: NativeGitRepository, ...args: A) => Promise<T | NativeGitRepository>,
    ...args: A
  ): Promise<T> {
    let answer = await call(this.#native, ...args);
    while (isHandle(answer)) {
      const held = answer;
      try {
        this.#give(held);
        answer = await call(held, ...args);
      } finally {
        gitRepositoryDispose(held);
      }
    }
    return answer;
  }

  /** {@link #ask} on the JS thread. */
  #askSync<A extends unknown[], T extends NativeGitAnswer>(
    call: (native: NativeGitRepository, ...args: A) => T | NativeGitRepository,
    ...args: A
  ): T {
    let answer = call(this.#native, ...args);
    while (isHandle(answer)) {
      const held = answer;
      try {
        this.#give(held);
        answer = call(held, ...args);
      } finally {
        gitRepositoryDispose(held);
      }
    }
    return answer;
  }

  /** The `answer` of `method`, onNull told of a null, for which the native code then gives a symbol of its reason. */
  #told<T>(method: string, answer: T): T | null {
    if (typeof answer !== "symbol") {
      return answer;
    }
    // What it throws, or a promise of its own rejects with, must neither take the answer nor end the process
    new Promise((done) => {
      done(this.#onNull?.(method, answer.description!));
    })
      .catch((error: unknown) => process.emitWarning(`GitRepository: onNull threw: ${inspect(error)}`))
      .catch(() => process.emitWarning("GitRepository: onNull threw what cannot be shown"));
    return null;
  }

  /** Gives `held`'s repository the environment of a filter's program. */
  #give(held: NativeGitRepository): void {
    gitRepositoryPrograms(held, () => programEnv(this.#variables ?? process.env));
  }

  /** Where the repository is and what it is, as `git rev-parse` tells. */
  public async info(): Promise<GitRepositoryInfo | null> {
    return infoOf(this.#told("info", await gitInfo(this.#native)));
  }

  /** {@link info} on the JS thread. */
  public infoSync(): GitRepositoryInfo | null {
    return infoOf(this.#told("info", gitInfoSync(this.#native)));
  }

  /**
   * The state of each of `paths` (relative: against the working directory) against the index, in their order. Its
   * attributes are read only where git does not trust the file's stat, its content only where the size does not tell.
   * One given with a `/` at its end, or ending in `/.` or `/..`, is a folder: never a file's state. Every path is
   * `"unknown"`, tracked ones too, where a config file cannot be read or parsed, or has an include only git can
   * follow. A filter's program that gives up (`status=abort`) does so for the path it was asked alone.
   * @throws GitRepositoryDamagedError where the index is damaged (as {@link GitRepositoryDamagedError} lists).
   */
  public async status(paths: readonly string[], options?: GitStatusOptions): Promise<GitFileStatus[]> {
    return statusesOf(await this.#ask(gitStatus, paths.map(askedPath), options?.ignored ?? false));
  }

  /** {@link status} on the JS thread. */
  public statusSync(paths: readonly string[], options?: GitStatusOptions): GitFileStatus[] {
    return statusesOf(this.#askSync(gitStatusSync, paths.map(askedPath), options?.ignored ?? false));
  }

  /**
   * The state of the attribute `name` for each of `paths` (relative: against the working directory; a path need not
   * exist, and is a folder's with a `/` at its end, or ending in `/.` or `/..`), as `git check-attr` prints it:
   * `"set"`, `"unset"`, `"unspecified"` or its value, macros expanded; the work tree's top as an empty path, which a
   * `*` matches; `builtin_objectmode` as git computes it from what is on disk: its mode; for a folder asked by its name
   * (no `/` at its end) the index's entry there decides, a gitlink's or else a folder's, and with no entry, as for a
   * folder asked with its `/`, it is a gitlink where it is a repository with a commit.
   * `null` where only git can tell: a path outside the work tree, `builtin_objectmode` of a path git cannot stat (none
   * there, the top), a `.gitattributes` read from the index that cannot be read there, a `GIT_ATTR_SOURCE` that names
   * no tree-ish git resolves (git fails), or a `core.attributesFile` git cannot expand. As git, the folders' files are
   * read from the tree `GIT_ATTR_SOURCE`, else `attr.tree`, names. In a bare repository a path is taken from its git
   * directory's top, which is where git takes a relative one from wherever in it git starts, and no folder's file is
   * read but from that tree; `builtin_objectmode` is `null` there. Else, as git, it reads from the index a
   * `.gitattributes` that does not open: in a conflict our side's, in a folder a sparse index holds as one entry the
   * one of its tree, as git 2.43 and later, where {@link tracked} can read such a tree. On Windows also where no line
   * nearer than the system's attributes file decides, unless `GIT_ATTR_NOSYSTEM` is set: that file is not looked for
   * there. For every path where a config file cannot be read or parsed, or has an include only git can follow.
   * @throws TypeError when `name` is no attribute name: letters, digits, `-`, `.` and `_`, not starting with `-`.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async attribute(paths: readonly string[], name: string): Promise<(string | null)[]> {
    return gitAttribute(this.#native, paths.map(askedPath), name);
  }

  /** {@link attribute} on the JS thread. */
  public attributeSync(paths: readonly string[], name: string): (string | null)[] {
    return gitAttributeSync(this.#native, paths.map(askedPath), name);
  }

  /**
   * The id of the blob git makes of each of `paths` (relative: against the working directory), files on disk, tracked
   * or not, as `git hash-object` prints it for the path from the work tree's top: of the content its `filter`,
   * `working-tree-encoding`, line ends and `ident` convert to, in the repository's object format. Nothing is written
   * to the repository. A link gives the id of the file it leads to, converted as the link's own name asks; a file in a
   * submodule is taken as this repository's.
   *
   * As `git hash-object`, it does not read the index: under `text=auto` or `core.autocrlf` it converts the CRLFs of a
   * file whose copy in the index has some, which `git add` keeps (as {@link status} answers), and a `.gitattributes`
   * gone from disk does not count. `core.safecrlf` changes no id.
   *
   * `null` for a path git has no id for (none there, a folder or a submodule, a link that leads to none or to a folder,
   * a file that cannot be read, a required filter that fails), and for one outside the work tree, a device, a FIFO or a
   * socket, one that changes at each read, one only the program of its filter can tell where
   * {@link GitRepositoryOptions.filters} is not `true`, and on Windows a link or a path through a symlinked folder.
   * Every path is `null` where a config file cannot be read or parsed, or has an include only git can follow.
   * @throws GitRepositoryDamagedError where the store of an object it reads (the tree `GIT_ATTR_SOURCE` names, else
   *  `attr.tree`) is damaged (as {@link GitRepositoryDamagedError} lists).
   *
   * @example
   * ```ts
   * const [id] = await repository.blobIds(["/repo/src/a.ts"]); // "5f1c…"
   * ```
   */
  public async blobIds(paths: readonly string[]): Promise<(string | null)[]> {
    return blobIdsOf(await this.#ask(gitBlobIds, paths.map(askedPath)));
  }

  /** {@link blobIds} on the JS thread. */
  public blobIdsSync(paths: readonly string[]): (string | null)[] {
    return blobIdsOf(this.#askSync(gitBlobIdsSync, paths.map(askedPath)));
  }

  /**
   * Whether git's ignore rules (`.gitignore`, `info/exclude`, `core.excludesFile`) leave out each of `paths` (relative:
   * against the working directory), tracked or not, as `git check-ignore --no-index` tells: in a nested repository too
   * by the rules of this one, the nested one's `.gitignore` files read as any folder's, but not its `info/exclude` or
   * config. A path below an ignored folder is ignored too; one not on disk is taken for a file. One given
   * with a `/` at its end, or ending in `/.` or `/..`, is a folder whatever is there and, as git also judges it, that
   * path with its `/`: `x/` is ignored where `x` is not by a rule `x/*` above it or a `*` in its own `.gitignore`. The
   * work tree's top is ignored by a line of stars alone (`*`). `null` outside the work tree, below a symlink, where an
   * ignore file fails to be read, and for every path where a config file cannot be read, the repository's own cannot be
   * parsed, or one has an include only git can follow.
   *
   * Where a line of the user's, the system's or an included config file does not parse, `null` is only what that file
   * may change: every path where it names `core.ignoreCase`, `core.precomposeUnicode` or an include, and a path no
   * other rule ignores where it names `core.excludesFile`, unless a file read after it sets the key. So it is too for a
   * value of `core.excludesFile` git refuses. With an `includeIf` of `hasconfig:` in any file, every path is
   * `null` there.
   */
  public async isIgnored(paths: readonly string[]): Promise<(boolean | null)[]> {
    const names = paths.map(askedPath);
    return ignoredOf(await gitIgnored(this.#native, names));
  }

  /** {@link isIgnored} on the JS thread. */
  public isIgnoredSync(paths: readonly string[]): (boolean | null)[] {
    const names = paths.map(askedPath);
    return ignoredOf(gitIgnoredSync(this.#native, names));
  }

  /**
   * The files in the index, byte for byte as `git ls-files -z` prints them at the top: names from there in byte order,
   * each ended by a NUL, an unmerged one once per stage, a submodule as one name; a folder a sparse index holds as one
   * entry, by the files of its tree, as git expands it. Unlike git, only the trees a name asked for may lie in are
   * read: git reads all of the entry, so in a folder not asked for a tree that is missing, no tree or deeper than
   * `core.maxTreeDepth` ends the entry for git, a name asked past it too, and a damaged one fails git, where this
   * lists what is asked. `null` also where the index cannot be read or holds what this library does not know; such a
   * tree is to be read and a partial clone lacks it (of one missing otherwise, what git lists is given); a config file
   * cannot be read
   * or parsed, or has an include only git can follow; a name in `folders` is empty, or leads out of the work tree by
   * `..` or as an absolute name; or a pathspec is one git refuses (empty, out of the work tree, of an unknown magic),
   * or asks by a `prefix:` that goes past its first wildcard or stands with `icase`, or by `attr:` of a built-in
   * attribute (`builtin_`), where the system's attributes cannot be read, or in the git directory of a repository with
   * a work tree, which are not covered. A bare repository's attributes come from `info/attributes`, the user's and
   * system's files and `attr.tree`, as git reads them.
   * `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS` have `pathspecs`
   * read as git has them, never `folders`.
   *
   * @example
   * ```ts
   * const names = (await repository.tracked())?.toString().split("\0").slice(0, -1);
   * const sources = await repository.tracked({ pathspecs: ["src/*.ts", ":(exclude)*.test.ts"] });
   * ```
   * @throws TypeError when `folders` or `pathspecs` is no array of strings, or both are given.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async tracked(options?: GitTrackedOptions): Promise<Buffer | null> {
    return this.#told("tracked", await gitTracked(this.#native, ...this.#trackedArgs(options)));
  }

  /** {@link tracked} on the JS thread. */
  public trackedSync(options?: GitTrackedOptions): Buffer | null {
    return this.#told("tracked", gitTrackedSync(this.#native, ...this.#trackedArgs(options)));
  }

  /**
   * The untracked entries, byte for byte as `git ls-files -z --others --exclude-standard` prints them at the top: names
   * from there in byte order, each ended by a NUL, a nested repository (and, with `directory`, an untracked folder)
   * ending in `/`. `null` as {@link tracked} (but for a folder a sparse index holds as one
   * entry, whose tree is read only where something is on disk at its name), and where
   * - a `.gitignore` marked skip-worktree and not on disk, which git reads from the index, cannot be read there;
   * - a folder the walk enters is, on Windows, a junction, or cannot be read but for a lack of permission: of one the
   *   user may not open nothing is listed, as git goes on past it with a warning;
   * - `ignored` is asked without `excludeStandard`, which git refuses;
   * - with `ignored` and `directory`, an ignored folder lies above the one all of `folders` or `pathspecs` lie in,
   *   where git stops;
   * - a pathspec has an empty part (`:(top)a//b`) and the folder before that part is there, where git fails.
   *
   * Of names in a submodule nothing is listed but, as in git, where it is not checked out and lies above the folder all
   * of `folders` lie in. With `ignored` and `directory`, as git does, an ignored folder is listed though
   * `pathspecs` do not match it, if one of them, up to its first wildcard, starts as its name does or its name as
   * that; an ignored repository is listed only where it is asked for whole, `ig` beside `ig/w` not counting (as git
   * 2.98). Unlike git, with `directory` an untracked folder holding a linked work tree whose record's `commondir` is
   * one git dies on (empty, unreadable, or a path below a missing folder) is listed whole (`in/`), where git dies
   * looking into it: judging it would ask each folder listed whole for a `.git`.
   * @throws TypeError when `folders` or `pathspecs` is no array of strings, or both are given.
   * @throws GitRepositoryDamagedError where the index is damaged (as {@link GitRepositoryDamagedError} lists).
   */
  public async untracked(options?: GitUntrackedOptions): Promise<Buffer | null> {
    return this.#told("untracked", await gitUntracked(this.#native, ...this.#untrackedArgs(options)));
  }

  /** {@link untracked} on the JS thread. */
  public untrackedSync(options?: GitUntrackedOptions): Buffer | null {
    return this.#told("untracked", gitUntrackedSync(this.#native, ...this.#untrackedArgs(options)));
  }

  /**
   * The files whose text holds one of `texts`, or with `allTexts` each of them, as `git grep -l -z -F` names them from
   * the top: names in byte order, each ended by a NUL. A text is taken as it is, never as a pattern, where git on macOS
   * composes it first, `e` and an accent to `é` (`core.precomposeUnicode`); one of several lines stands for each of its
   * lines, and an empty one for every file but an empty one. The tracked files are searched as the work tree has them,
   * but a submodule, a symlink, one deleted, one that cannot be read, and one marked skip-worktree; one marked
   * assume-unchanged as the index has it. One behind a folder that is now a symlink, deleted for {@link status}, is
   * searched by its path, but with `untracked`, as git does. A file whose stat is the index's, and which git does not
   * convert, is searched in the index's blob where a pack has it, not opened.
   *
   * `null` where only git can tell: with `ignoreCase`, for a text that is not ASCII, whose case git folds by its
   * locale, but in C, which knows no other letter, and in one of UTF-8 for the letters of Latin-1 other than `å`, `ß`,
   * `ÿ` and the sign `µ` (a `k` and an `s` match by ASCII alone, where git in a UTF-8 locale takes the Kelvin sign and
   * `ſ` for them too), and for any on Windows, with musl, or on macOS where the environment names no locale it has;
   * where `submodule.recurse`, looked at only for a submodule asked for, has git search it; without `binary`, for a
   * file whose `diff` attribute cannot be told; for `index` with `untracked`, which git refuses; with no work tree, but
   * for a `revision`; where an object to read is missing in a partial clone, which may fetch it; and where
   * {@link tracked}, or with `untracked` {@link untracked}, has no answer. A pathspec by `attr:` goes by the attributes
   * on the disk, then the index's but for a `revision`; it is `null` with `untracked`, and for a `revision` asked from
   * outside the work tree.
   * @throws TypeError when `texts` is no string, nor an array of one or more; when both `folders` and `pathspecs` are
   *   given. The reason of `signal`, once it aborts.
   * @throws GitRepositoryDamagedError where the index, which it does not read for a `revision`, or the store of an
   *   object it reads, is damaged (as {@link GitRepositoryDamagedError} lists): an object the index or the commit
   *   names that is gone or no blob too, but for the empty blob, whose id gives its content. Without `binary`, a
   *   binary file is judged by its start alone: damage past it is not told.
   */
  public async search(texts: string | readonly string[], options?: GitSearchOptions): Promise<Buffer | null> {
    return this.#search("search", texts, options);
  }

  /** {@link search} on the JS thread, where no `signal` can stop it once begun. */
  public searchSync(texts: string | readonly string[], options?: GitSearchOptions): Buffer | null {
    return this.#searchSync("search", texts, options);
  }

  /**
   * The lines that hold one of `texts`, byte for byte as `git grep -n -z -I -F --full-name` prints them: the file's
   * name from the top, a NUL, the line's number from 1, a NUL, the line and a `\n`. A line is given once, whatever it
   * holds, with the `\r` it ends in and any NUL in it; the last one of a file gets its `\n` where it has none. The
   * files are those {@link search} names with `binary: false`, in its order, and so are `null` and what is thrown.
   * {@link searchLineRecords} reads them.
   */
  public async searchLines(texts: string | readonly string[], options?: GitSearchLinesOptions): Promise<Buffer | null> {
    return this.#search("searchLines", texts, options);
  }

  /** {@link searchLines} on the JS thread, where no `signal` can stop it once begun. */
  public searchLinesSync(texts: string | readonly string[], options?: GitSearchLinesOptions): Buffer | null {
    return this.#searchSync("searchLines", texts, options);
  }

  /**
   * The lines {@link searchLines} gives, each as its file, its number and its text.
   *
   * @example
   * ```ts
   * for (const { path, line, text } of (await repository.searchLineRecords("TODO", { words: true })) ?? []) {
   *   console.log(`${path}:${line}: ${text}`);
   * }
   * ```
   */
  public async searchLineRecords(
    texts: string | readonly string[],
    options?: GitSearchLinesOptions,
  ): Promise<GitSearchLine[] | null> {
    return searchLinesOf(await this.#search("searchLineRecords", texts, options));
  }

  /** {@link searchLineRecords} on the JS thread, where no `signal` can stop it once begun. */
  public searchLineRecordsSync(
    texts: string | readonly string[],
    options?: GitSearchLinesOptions,
  ): GitSearchLine[] | null {
    return searchLinesOf(this.#searchSync("searchLineRecords", texts, options));
  }

  /**
   * What became of the work tree, byte for byte as `git status --porcelain -z --no-renames --untracked-files=normal`
   * prints it: for each path that changed two letters, `HEAD` against the index and the index against the work tree, a
   * space, its name from the top and a NUL; then `?? ` before each untracked name, and with `ignored` `!! ` before
   * each ignored one. With `renames`, as without `--no-renames`: a renamed entry (`R  new`) is followed by its old
   * name and a NUL, and a file renamed on disk alone is one once `git add --intent-to-add` tells git of it. A
   * submodule counts as git has it, its own untracked files too, but for what `diff.ignoreSubmodules`,
   * `submodule.NAME.ignore` or its `ignore` in `.gitmodules` have git pass over, or `ignoreSubmodules` in place of
   * them all; with `untracked: "no"` those files count only where one of the last three is `none`. `null` as
   * {@link untracked} (but for `indexFile`), and where
   * - {@link status} says `"unknown"` of a tracked file, but for one in a folder the user may not enter, which git
   *   status passes over, and one nothing converts of another length than the index recorded: that is ` M` whatever its
   *   content, as git status reads no such file (before git 2.98, none that is converted either);
   * - a submodule cannot be answered for itself: its `.git` is no repository's, or a symlink is in its place;
   * - a submodule is compared without `ignoreSubmodules` and git refuses `submodule.NAME.ignore` or `.gitmodules`;
   * - with `renames`, where files deleted (for copies, or changed) are to be compared with added ones: an added or
   *   unmerged one that cannot be read or of which only git can tell what it converts to, an object missing, the
   *   index's blob of a changed file replaced under `core.sparseCheckout`, or, of a file with CRLF line ends, a
   *   `diff` attribute as for {@link diff};
   * - `HEAD`, its commit or a tree is missing;
   * - an attribute is read where `GIT_ATTR_SOURCE` names no tree-ish git resolves, or with `renames` the environment
   *   sets a `GIT_BASENAME_FACTOR` that is not 0 to 100;
   * - a pathspec is one git refuses (empty, out of the work tree, of an unknown magic), or asks by a `prefix:` that
   *   goes past its first wildcard or stands with `icase`, or by `attr:` as {@link tracked} does not cover;
   * - `ignored` is asked with `untracked: "no"`, which git refuses;
   * - untracked files are asked for by a pathspec left with an empty part (`:(top)a//b`) and the folder before that
   *   part is there: git status fails of it, or lists nothing.
   *
   * `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS` have `pathspecs`
   * read as git has them, never `folders`. In a folder a sparse index holds as one entry, `pathspecs` and `folders`
   * find what they name as git does with `index.sparse` false: with it git matches only the entry, so that its
   * own name lists all in it, and a name in it nothing.
   *
   * @example
   * ```ts
   * const changes = (await repository.changes({ untracked: "all" }))?.toString().split("\0").slice(0, -1);
   * const sources = await repository.changes({ pathspecs: ["src/*.ts", ":(exclude)*.test.ts"] });
   * ```
   * @throws TypeError when `untracked` or `ignoreSubmodules` is none of those it takes, `folders` or `pathspecs` is no
   *  array of strings, or both are given.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async changes(options?: GitChangesOptions): Promise<Buffer | null> {
    const args = this.#changesArgs(options);
    return args && this.#told("changes", await this.#ask(gitChanges, ...args));
  }

  /** {@link changes} on the JS thread. */
  public changesSync(options?: GitChangesOptions): Buffer | null {
    const args = this.#changesArgs(options);
    return args && this.#told("changes", this.#askSync(gitChangesSync, ...args));
  }

  /**
   * Every entry of the config in the order git reads them, as `git config --list` prints them: the system's, the user's
   * and the repository's files, then the entries of `GIT_CONFIG_COUNT` and of `GIT_CONFIG_PARAMETERS`, what each
   * includes where it stands. A key set several times is listed each time: git takes the last one of a single value.
   * Where the environment sets `GIT_CONFIG`, that file alone, its includes not followed (with `local`, which
   * git refuses together, the repository's).
   *
   * Where `git config --list` fails, whatever the reason, the list is what could be read: it may be short, and nothing
   * in it says so. Of a file with a line that does not parse it holds the entries above that line, of one that cannot
   * be read or an include git refuses none, of the environment none where git cannot parse its entries, and all of
   * every other file. With `local` it is empty where the repository has no config file.
   *
   * `null` where there is no repository, it is another user's, or the environment names it by a folder git fails on
   * (`GIT_WORK_TREE`, `GIT_OBJECT_DIRECTORY`), as for every method; and where git may have another list:
   * - a config file fails to be read, as with no file descriptor left;
   * - beside a config git refuses, `root` is in a bare repository or a `.git` folder, which that config may forbid;
   * - an include or an `includeIf` condition is one only git can follow: `%(prefix)/` where `git` on `PATH` does not
   *   tell where it is installed (never on Windows), or on Windows a `gitdir:` that matches only one spelling of the
   *   folder, or an `onbranch:` of reftables that cannot be read. A condition git 2.98 does not know never holds;
   * - includes go deeper than git follows them, as those of a file that includes itself;
   * - a file holds a NUL, where git ends a value;
   * - the `git` on `PATH` does not tell where the system's file is, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM`
   *   unset: it is a script that does more than `exec` another, and never on Windows. A relative or an empty folder of
   *   `PATH` is looked in from `root`, as for a git started there. With no `git` there the file is `/etc/gitconfig`;
   *   with no `PATH`, git is looked for where `exec` looks;
   * - `GIT_CONFIG` names `-`, git's input;
   * - the repository has a version or an extension git does not take: git passes over it, and lists the other files'
   *   entries. With `local`, where git fails, its own are listed;
   * - a key or a value is not valid UTF-8, which a string cannot hold.
   *
   * @example
   * ```ts
   * const name = (await repository.config())?.findLast(([key]) => key === "user.name")?.[1];
   * ```
   */
  public async config(options?: GitConfigOptions): Promise<GitConfigEntry[] | null> {
    return this.#told("config", await gitConfig(this.#native, configFilesOf(options)));
  }

  /** {@link config} on the JS thread. */
  public configSync(options?: GitConfigOptions): GitConfigEntry[] | null {
    return this.#told("config", gitConfigSync(this.#native, configFilesOf(options)));
  }

  /**
   * The ref each of `names` means to git, in their order, looked up as `git rev-parse` does: itself (`HEAD`,
   * `worktrees/NAME/HEAD`), then below `refs/`, `refs/tags/`, `refs/heads/` and `refs/remotes/`, then a remote's
   * `HEAD`, one that starts with `refs/` too; `@` is `HEAD`. A symbolic ref that leads to none (`HEAD` of a new
   * repository) is given, its `oid` `null`, where no other answers.
   *
   * A ref is `null` where there is none: for an object id, an expression (`main~2`), a name git refuses, or a ref that
   * holds no object id; also for a name that is no string, itself alone. The object is not looked for. The whole answer
   * is `null` also where the repository's own config file cannot be parsed, the damage of a file of the refs is met or
   * one cannot be read, or a name is not valid UTF-8, which a string cannot hold.
   *
   * @example
   * ```ts
   * const [head, main] = (await repository.refs(["HEAD", "main"])) ?? [];
   * const branch = head?.target; // "refs/heads/main"; null: detached
   * const born = head?.oid != null; // false: no commit yet
   * ```
   */
  public async refs(names: readonly string[]): Promise<(GitRef | null)[] | null> {
    return refsOf(this.#told("refs", await gitRefs(this.#native, names)));
  }

  /** {@link refs} on the JS thread. */
  public refsSync(names: readonly string[]): (GitRef | null)[] | null {
    return refsOf(this.#told("refs", gitRefsSync(this.#native, names)));
  }

  /**
   * The refs at and below `options.prefix` as `git for-each-ref` lists them, in the byte order of their names. Left
   * out, as git does: a ref that holds no object id or a name git refuses, and a symbolic one that leads to none.
   * `HEAD` is not among them. `null` as {@link refs}.
   */
  public async refList(options?: GitRefListOptions): Promise<GitRef[] | null> {
    return refListOf(this.#told("refList", await gitRefList(this.#native, prefixOf(options))));
  }

  /** {@link refList} on the JS thread. */
  public refListSync(options?: GitRefListOptions): GitRef[] | null {
    return refListOf(this.#told("refList", gitRefListSync(this.#native, prefixOf(options))));
  }

  /**
   * The repository's work trees as `git worktree list --porcelain` tells them and in its order, the main one (or the
   * bare repository) first. `null` as {@link refs}, a path's or a lock's text as a name's, and where the order of two
   * paths that differ in case hangs on a `core.ignoreCase` the environment may set.
   */
  public async worktrees(): Promise<GitWorktree[] | null> {
    return worktreesOf(this.#told("worktrees", await gitWorktrees(this.#native)));
  }

  /** {@link worktrees} on the JS thread. */
  public worktreesSync(): GitWorktree[] | null {
    return worktreesOf(this.#told("worktrees", gitWorktreesSync(this.#native)));
  }

  /**
   * The files that differ between a tree and the work tree, the index or another tree, byte for byte as `git diff`
   * prints them at the top, in git's order: `diff.orderFile`'s, else their names'; empty when nothing differs:
   * `git diff --raw --no-abbrev -z --no-renames --no-ext-diff --no-textconv --ignore-submodules=<ignoreSubmodules>`, then
   * `<from>` for the work tree, `--cached <from>` for the index, `<from> <to>` for two trees, and nothing for
   * `from: { index: true }`, the index against the work tree; `--numstat`,
   * `--raw --numstat` or, for `"hunks"`, `--name-status` and the hunks' headers of `-p -U0 --inter-hunk-context=0` in
   * place of `--raw` for the formats that count lines. Git's `diff.*` config is not read, but `diff.orderFile`, whose
   * patterns order the changes as git's, against the work tree `diff.autoRefreshIndex`, `diff.<driver>.binary` and, by
   * the formats that count, `diff.indentHeuristic`, `diff.algorithm` and `diff.<driver>.algorithm`, which git keeps for
   * the files after it, and for `"hunks"` `diff.submodule`. The lines `histogram` finds are those of git 2.54 and
   * later, which looks again for equal lines in a hunk it moved. Two trees cost what their change costs,
   * as folders equal on both sides are not read; the index is read whole, and against the work tree each file it has is
   * asked for its stat. Counting lines reads both sides of each change listed, on several threads.
   *
   * `"patch"` is the text of one command run without `GIT_DIFF_OPTS`, whatever the config says of how a patch is shown:
   *
   * ```text
   * git -c core.quotePath=false -c diff.suppressBlankEmpty=false diff -p --full-index -U<context>
   *   --inter-hunk-context=0 --src-prefix=<srcPrefix> --dst-prefix=<dstPrefix> --submodule=short --no-color
   *   --no-ext-diff --no-textconv --ignore-submodules=<ignoreSubmodules> (-M -l0 | --no-renames) <sides> -- <paths>
   * ```
   *
   * Its names and lines are the bytes git has, UTF-8 or not. A binary file is one line, `Binary files
   * <srcPrefix><name> and <dstPrefix><name> differ` (`/dev/null` for no file).
   *
   * With `binary` that command has `--binary`, and in place of the line stands the file's data, whole (`literal`) or as
   * a `delta` from the other side where that is smaller, the new side's first, then the old one's. It is a patch
   * `git apply` takes back, and `git apply -R`, every byte of it; it is not git's bytes. All around the data is git's,
   * but the data is deflated by another library, and its deltas are found another way: two builds of a 2.3 MB addon
   * differ by 624 KB of patch, 589 KB in git's, where the two files whole would take 3.4 MB. Files past
   * `core.bigFileThreshold` (512 MiB) are in it too, as in git's: with `--binary` no size makes a file binary, and a
   * text past it has its lines, up to the 1023 MiB below. `git apply` itself refuses a patch of about 1 GiB.
   *
   * Against the work tree `"raw"` has zeros for an id git has not worked out: that of a file whose stat is not the
   * index's, but for an added one where `renames` had git look for what it was renamed from. An unmerged file is the
   * one on disk; from the index it is a `U`, then the change of our side of it, where there is one, whose hunks and
   * patch are those of `git diff --ours`: the combined patch (`diff --cc`) git shows unasked is not given. A
   * submodule is changed by another commit checked out, or by changes in it, by default but for untracked files.
   *
   * `null` also where
   * - a revision is none {@link resolve} tells, or leads to no tree;
   * - an entry of `diff.orderFile` is an `:(optional)` path whose stat fails but for its absence, from the home or
   *   git's install folder; or the last names no file git reads, where a change is found;
   * - with `mergeBase` there is no such ancestor or more than one, or a side is no commit;
   * - an object is missing (a partial clone);
   * - an attribute is read where `GIT_ATTR_SOURCE` names no tree-ish git resolves, or with `renames` the environment
   *   sets a `GIT_BASENAME_FACTOR` that is not 0 to 100;
   * - against the index or the work tree under `core.sparseCheckout`, lines are counted, or deleted files compared
   *   with added ones for `renames`, where the blob the index has of a changed file is replaced;
   * - a name in `folders` is empty, or leads out of the work tree by `..` or as an absolute name, or is absolute in a
   *   bare repository;
   * - for the index: it cannot be opened, or holds what this library does not know;
   * - a name `untracked` lists is none for `folders`, or neither tracked nor new, nor a folder of such files: gone,
   *   ignored, in a submodule or beyond a link, where `git add` fails; and where it adds nothing and says nothing: an
   *   empty folder, one of ignored files alone, a file in a nested repository, `.git`, or, under `core.ignoreCase`, a
   *   name in other letters than the disk's or the index's (a folder with tracked files so named is taken, and its
   *   new files are left out, as git leaves them);
   * - with `renames`, a file with CRLF line ends whose `diff` attribute {@link attribute} cannot tell; between two
   *   revisions, as git, no `.gitattributes` of the index decides it. The scores are those of git 2.44 and later;
   * - counting lines, where a file is counted: `binary`, `funcname` or `xfuncname` of the driver `default` is set (for
   *   `renames` too, where it reads them); one counted, or the source of one renamed, whose `diff` attribute
   *   {@link attribute} cannot tell; for the index, there is no work tree; {@link config} cannot tell where the
   *   system's config is, by the `git` on `PATH`; a side counted is over 1023 MiB, where git fails too;
   *   `diff.algorithm` names none git knows, or the `algorithm` of a counted file's driver has no value;
   *   `diff.indentHeuristic` is no boolean; for `"hunks"`, a submodule is counted and the last
   *   value of `diff.submodule` git knows is `diff`;
   * - for `"patch"`, a hunk starts after line 1 and only git can tell its heading: the file's `diff` attribute names a
   *   language whose rule is not known here (`ada`, `bibtex`, `fortran`, `fountain`, `matlab`, `objc`, `pascal`,
   *   `scheme`, `tex`); `diff.<driver>.xfuncname` or `funcname` is set, for a language too; the line found by the rule
   *   of a language has bytes that are no UTF-8, or letters or spaces past ASCII where the rule asks for one, which
   *   git reads by its locale; or a line the rule is asked of has a NUL. The rules known, of `bash`, `cpp`, `csharp`,
   *   `css`, `dts`, `elixir`, `golang`, `html`, `ini`, `java`, `kotlin`, `markdown`, `perl`, `php`, `python`, `r`,
   *   `ruby`, `rust` and `swift`, are those of git 2.98. Files added or deleted, and a `context` of the whole file,
   *   need no heading and have an answer, though git would refuse the driver's expression;
   * - for `"patch"`, the blob of a binary file is replaced, or there is no memory for the text;
   * - `core.bigFileThreshold` is a value git refuses, where git reads it: counting lines, where it judges a side by its
   *   size: one counted whose `diff` attribute does not say and that it did not read before (with `binary` it reads
   *   first both sides of one whose two ids differ), or a link's whatever it says; the new side only where the old one
   *   is not binary, but for `"hunks"` and `"patch"` both sides of a file that changed kind; and where git hashes a
   *   file of the work tree: a racy one, one it counts, or, with `renames` or counting lines, a racy one it reads in
   *   place of a blob (of the index's stat and id, converted by nothing): counted, for a binary file only where its two
   *   ids differ, and for `"hunks"` and `"patch"` where the other side was read for its content (not one its `diff`
   *   attribute calls text, nor one read for a rename) or either is no regular file; and in any format against the work
   *   tree where git drops a change of the stat alone, then refreshes the index it can lock and hashes a file whose
   *   stat changed there.
   *
   * Against the work tree, `null` as {@link changes} too but for what is configured of `status` and of submodules,
   * which this git diff does not read, and where
   * - `from` is left out or `mergeBase` asked, and `HEAD` has no commit yet;
   * - only git can tell what it converts a file to, as {@link GitFileStatus} `"unknown"` says, whose content is needed:
   *   of those whose stat is not the index's, one of the mode `from` has it in; with `renames`, an added one where
   *   another is deleted; and, counting lines, each one listed;
   * - a file changes at each of three reads of it. A tracked one in a folder the user may not enter is deleted, as
   *   git diff has it, or from the index not listed;
   * - from the index with `renames`, a deleted file is told as renamed to an unmerged one;
   * - counting lines: a file listed is so converted, or a FIFO is listed;
   * - for `"patch"`: a filter makes a text of an empty file, which git shows empty beside that text's id, or its
   *   program gave up on a file after it had filtered one listed, whose id git may show as it is;
   * - a pathspec is one git refuses, or not covered: those {@link changes} names, but for one with an empty
   *   part, read by the same environment and as there in a sparse index.
   *
   * @example
   * ```ts
   * const list = await repository.diff({ from: "main", mergeBase: true, untracked: true, format: "name-only" });
   * const changed = list?.toString().split("\0").slice(0, -1);
   * const added = await repository.diff({ untracked: ["src/new.ts"], format: "patch", renames: true });
   * const staged = await repository.diff({ to: { index: true } });
   * const unstaged = await repository.diff({ from: { index: true } });
   * const patch = await repository.diff({ from: "main", format: "patch", context: 1 });
   * const backup = await repository.diff({ format: "patch", binary: true });
   * const inside = await repository.diff({ format: "patch", srcPrefix: "a/lib/", dstPrefix: "b/lib/" });
   * ```
   * @throws TypeError when `format`, `algorithm`, `ignoreSubmodules` or a letter of `filter` is none git knows, `from` or `to` is no string,
   *  `{ index: true }` or null, `from` is the index beside `to`, `mergeBase` or `untracked`, `context` is no
   *  number, `srcPrefix` or `dstPrefix` is no string, has a NUL or starts with `/`, `untracked` is neither a boolean
   *  nor an array of strings, `folders` or `pathspecs` is no such array, or both are given.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async diff(options?: GitDiffOptions): Promise<Buffer | null> {
    return this.#told("diff", await this.#ask(gitDiff, ...this.#diffArgs("diff", options, diffFormat(options))));
  }

  /** {@link diff} on the JS thread. */
  public diffSync(options?: GitDiffOptions): Buffer | null {
    return this.#told("diff", this.#askSync(gitDiffSync, ...this.#diffArgs("diff", options, diffFormat(options))));
  }

  /**
   * The files `diff({ format: "patch" })` shows, as records: each file's names, modes and hunks, each hunk's lines
   * changed, and with `text` the patch itself, made in the same pass, of which a file and a hunk each know their part.
   * Nothing is quoted or left to parse. A file whose stat alone changed is not there, as in the patch.
   *
   * With `renames`, every deleted file is compared with every added one, however many there are: a `diff.renameLimit`
   * in git's config is not read.
   *
   * With a `context` of 1 or more the lines changed are those `--numstat` counts; with 0, those of `-U0`, which git
   * at times finds elsewhere. Each hunk's `runs` leave the context out, so the default serves for the lines alone.
   *
   * With `moved`, each hunk tells the lines `git diff --color-moved=blocks --color-moved-ws=allow-indentation-change`
   * marks as moved, looked for among all the files the call gives, those of `untracked` too, and no other: what
   * `folders`, `pathspecs` or `filter` leave out moved nowhere.
   *
   * `null` where `diff({ format: "patch" })` is, but for a hunk whose heading only git can tell: its
   * `heading` is `null` then, and so is `text`; all else is there. With `moved`, `null` too where git refuses
   * `core.whitespace` or a changed file's `whitespace` attribute, and where how wide git takes a tab to be cannot be
   * told: on Windows, of a changed line indented by one, where no file of the repository or the user sets that
   * attribute, as git's system attributes are not known there.
   *
   * ```ts
   * const changed = await repository.diffRecords({ from: "main", renames: true });
   * for (const { path, hunks } of changed?.files ?? []) {
   *   const added = hunks.flatMap((hunk) => hunk.runs).filter((run) => run.newCount > 0);
   *   console.log(path, added.map((run) => `${run.newStart}+${run.newCount}`));
   * }
   *
   * // All that differs from HEAD now, as git status tells it, with its lines
   * const now = await repository.diffRecords({ renames: true, untracked: true, untrackedApart: true });
   * const letters = now?.files.map((file) => `${file.untracked ? "?" : file.status} ${file.path}`);
   *
   * const whole = await repository.diffRecords({ from: "main", text: true });
   * const parts = whole?.files.map((file) => whole.text?.subarray(file.textStart, file.textEnd));
   * ```
   * @throws TypeError when `algorithm`, `ignoreSubmodules` or a letter of `filter` is none git knows, `from` or `to` is no string, `{ index: true }` or
   *  null, `from` is the index beside `to`, `mergeBase` or `untracked`, `context` is no number, `srcPrefix` or
   *  `dstPrefix` is no string, has a NUL or starts with `/`, `untracked` is neither a boolean nor an array of strings,
   *  `untrackedApart` is asked without `untracked`, `folders` or `pathspecs` is no such array, or both are given.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async diffRecords(options?: GitDiffRecordsOptions): Promise<GitDiffRecords | null> {
    const format = options?.text ? NATIVE_RECORDS_TEXT : NATIVE_RECORDS;
    return diffRecordsOf(
      this.#told("diffRecords", await this.#ask(gitDiffRecords, ...this.#diffArgs("diffRecords", options, format))),
    );
  }

  /** {@link diffRecords} on the JS thread. */
  public diffRecordsSync(options?: GitDiffRecordsOptions): GitDiffRecords | null {
    const format = options?.text ? NATIVE_RECORDS_TEXT : NATIVE_RECORDS;
    return diffRecordsOf(
      this.#told("diffRecords", this.#askSync(gitDiffRecordsSync, ...this.#diffArgs("diffRecords", options, format))),
    );
  }

  /**
   * The id `revision` names as `git rev-parse --short` prints it, in lower case: its first digits, as many as
   * `core.abbrev` asks (unset: as git 2.56 takes for the number of packed objects, 7 at least), and more while another
   * object of the repository starts with them. The object of a full id need not exist. `null` where {@link resolve}
   * tells no id, and for other than a full id where it is `null` for the whole; also where the config cannot be read as
   * {@link config} reads it (the system's, not found, counts where neither `length` nor another file's `core.abbrev`
   * tells the digits), or an objects folder cannot be read.
   * For more than one, {@link shortIds}.
   * @throws TypeError when `revision` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async shortId(revision: string, options?: GitShortIdOptions): Promise<string | null> {
    const short = this.#told("shortId", await gitShortIds(this.#native, ...this.#shortIdArgs(revision, options)));
    return idsOf(short)?.[0] ?? null;
  }

  /** {@link shortId} on the JS thread. */
  public shortIdSync(revision: string, options?: GitShortIdOptions): string | null {
    const short = this.#told("shortId", gitShortIdsSync(this.#native, ...this.#shortIdArgs(revision, options)));
    return idsOf(short)?.[0] ?? null;
  }

  /**
   * {@link shortId} of each of `revisions`, the repository looked at once for all. Of each, `null` where git names no
   * object by it or it is no string, `undefined` where only git can tell, as {@link resolve}, or where an objects
   * folder cannot be read; `null` for the whole where the repository or its config cannot be read.
   *
   * @example
   * ```ts
   * const short = (await repository.shortIds(commits)) ?? [];
   * ```
   * @throws TypeError when `revisions` is no array.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async shortIds(
    revisions: readonly string[],
    options?: GitShortIdOptions,
  ): Promise<(string | null | undefined)[] | null> {
    const [native, asked] = this.#revisionsArgs(revisions);
    return idsOf(this.#told("shortIds", await gitShortIds(native, asked, digitsOf(options))));
  }

  /** {@link shortIds} on the JS thread. */
  public shortIdsSync(revisions: readonly string[], options?: GitShortIdOptions): (string | null | undefined)[] | null {
    const [native, asked] = this.#revisionsArgs(revisions);
    return idsOf(this.#told("shortIds", gitShortIdsSync(native, asked, digitsOf(options))));
  }

  /**
   * The full id of the object each of `revisions` names, as `git rev-parse --verify` reads one: a ref, a full or short
   * id, `HEAD~2`, `v1^{commit}`, `main@{upstream}`, `main@{push}` (`@{p}`; both as
   * git 2.98), `v1-2-g1a2b3c4` (as `git describe` names a commit),
   * by a reflog `main@{1}`, `main@{2.days.ago}` and `@{-1}` (the branch checked out before), `main:packages/a`,
   * `HEAD:./a` (from `root`), or `:a` and `:2:a`, files of the index ({@link shortId} goes the other way, to an id's
   * first digits). A full id alone stands for itself, its object there or not. Of each, `null`: git names no object by
   * it, as a short id of several, a number past the end of a reflog, or one that is no string; `undefined`: only git
   * can tell, as for
   * a file of the refs or a reflog that does not read. Of `:/text` and `^{/text}`, whose `text` is
   * a regular expression, one with any of `^$.[]|()*+?{}\` is answered on macOS and on Linux with glibc alone, where
   * git is built with the system's `regcomp`, and not past 1,024 characters or about 300 repeats, alternatives and
   * groups, each repeat counted as often as it writes out what it repeats. With letters past ASCII in `text`
   * or a message, both are `undefined` on FreeBSD, and on macOS where `LC_ALL`, `LC_CTYPE` or `LANG` of `env` names no
   * locale there is. `@{upstream}`, `@{push}` and a short id of several objects are `undefined` also where the config
   * cannot be read whole or git refuses a value of it, the first two where the remote is one of
   * `.git/remotes` or `.git/branches`, or `transfer.credentialsInUrl` is `die` and a URL of it has an `@`. A date is
   * read as git reads one, from the clock back or from `GIT_TEST_DATE_NOW`; it is `undefined` where that is 2^31 (2038)
   * or later, where it counts back more than 2^31 seconds (68 years) in weekdays, has a larger number that is no
   * time in seconds from 1970 to 2099, or is in the local time zone with `TZ` of `env` not the process's own (on
   * Windows: set).
   *
   * @example
   * ```ts
   * const [head, fork] = (await repository.resolve(["HEAD", "main~3"])) ?? [];
   * ```
   * @throws TypeError when `revisions` is no array.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async resolve(revisions: readonly string[]): Promise<(string | null | undefined)[] | null> {
    return idsOf(this.#told("resolve", await gitResolve(...this.#revisionsArgs(revisions))));
  }

  /** {@link resolve} on the JS thread. */
  public resolveSync(revisions: readonly string[]): (string | null | undefined)[] | null {
    return idsOf(this.#told("resolve", gitResolveSync(...this.#revisionsArgs(revisions))));
  }

  /**
   * The object each of `revisions` names, as `git cat-file --batch` reads it. Of each, `null` and `undefined` as
   * {@link resolve}, the second also for one there is no memory for, whose file cannot be opened now or whose pack is
   * of a version this library does not read; `null` for one that is no string, itself alone.
   * @throws TypeError when `revisions` is no array.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async read(revisions: readonly string[]): Promise<(GitObject | null | undefined)[] | null> {
    return objectsOf(this.#told("read", await gitRead(...this.#revisionsArgs(revisions))));
  }

  /** {@link read} on the JS thread, whose event loop it must be back in for the memory of an object past 64 MiB to be
   *  given back. */
  public readSync(revisions: readonly string[]): (GitObject | null | undefined)[] | null {
    return objectsOf(this.#told("read", gitReadSync(...this.#revisionsArgs(revisions))));
  }

  /**
   * Writes `objects` into the repository, as `git hash-object -w` does each, and gives their ids in order: git, and the
   * next call of any {@link GitRepository}, finds them. No ref, index or file of the work tree changes. A tree, commit
   * or tag may name objects of the same call, in any order, or of none: whether they are there is not checked, only its
   * form is, and its bytes are stored as given.
   *
   * It is written as git does in a repository in use: each new object as a file, or all as one pack from as many on as
   * `fetch.unpackLimit` or `transfer.unpackLimit` says (100), synced as `core.fsync` and `core.fsyncMethod` say, with
   * the modes of `core.sharedRepository`. By default a pack is synced and a file of its own is not, so such an object
   * is no safer in a power cut than git's own. One already there is only made young, so that git's upkeep, which
   * deletes an object no ref leads to after two weeks, starts to count anew; it is written again where it cannot be
   * made young, or where a power cut left its file empty or its pack cut. With `{ fresh: true }` a repository just
   * made, such as a test's fixture, is written quicker, none of that followed.
   *
   * Each file appears whole or not at all: blobs, then trees, commits and tags, those of a type in the order given.
   * Where the process ends half way, git reads all it had, and passes over what is left behind. `null` where git finds
   * no repository, refuses its config or only git can read it: then nothing is written.
   * @throws TypeError, before anything is written, for an object `git hash-object` refuses (a tree out of order, a
   *  commit without its author), one over 1 GiB, data that is no `Uint8Array`, or a `fresh` that is no boolean.
   * @throws Error with the system's `code` (`"ENOSPC"`, `"EACCES"`) where a file cannot be written: some of the
   *  objects may be there, and the call may be made again.
   *
   * @example
   * ```ts
   * const [id] = (await repository.writeObjects([{ type: "blob", data: Buffer.from("hello\n") }])) ?? [];
   * ```
   */
  public async writeObjects(
    objects: readonly GitNewObject[],
    options?: GitWriteObjectsOptions,
  ): Promise<string[] | null> {
    const args = this.#newObjectsArgs(objects, options);
    return writtenOf(this.#told("writeObjects", await gitWriteObjects(...args)), args[1].length);
  }

  /** {@link writeObjects} on the JS thread. */
  public writeObjectsSync(objects: readonly GitNewObject[], options?: GitWriteObjectsOptions): string[] | null {
    const args = this.#newObjectsArgs(objects, options);
    return writtenOf(this.#told("writeObjects", gitWriteObjectsSync(...args)), args[1].length);
  }

  /**
   * Writes the index of a repository that has none, as `git read-tree` and `git update-index --refresh` leave it: of
   * all in `from`, the id of a tree (or of a commit or a tag leading to one), or of the entries it lists, in any order.
   * With each file on disk whose content is its entry's goes its stat, so that git finds it unchanged without a
   * refresh; one that differs or is gone is told as such. `null` where git finds no work tree or only git can read the
   * repository, or an object of `from`, as one gone that a partial clone may fetch: then nothing is written.
   *
   * Never over an index that is there: to write another, remove the index first. It is made as git makes it, as
   * `index.lock`, then renamed. The objects come first: an entry's blob must be in the repository (a submodule's commit
   * need not). No ref, object or file of the work tree changes.
   *
   * For now it is for a repository the caller has just made, such as a test's fixture: a sparse checkout is not
   * followed, and a file only a filter's program can tell (`filter.<name>.clean`, but for Git
   * LFS's) has no stat until git refreshes the index.
   * @throws TypeError, before anything is written, where `from` is no tree of the repository, or for an entry git
   *  refuses: a path twice, one through another entry's or into `.git`, another mode, or a
   *  blob that is not there, nor to be fetched.
   * @throws Error with the `code` `"EEXIST"` where there is an index, or a lock of one; with the system's where the
   *  file cannot be written, as in a folder that is not there, which is not made.
   *
   * @example
   * ```ts
   * repository.writeIndexSync([{ path: "hello.txt", mode: 0o100644, id }]);
   * ```
   */
  public async writeIndex(from: string | readonly GitNewIndexEntry[]): Promise<true | null> {
    return wrote(this.#told("writeIndex", await gitWriteIndex(...this.#newIndexArgs(from)))) === null ? null : true;
  }

  /** {@link writeIndex} on the JS thread. */
  public writeIndexSync(from: string | readonly GitNewIndexEntry[]): true | null {
    return wrote(this.#told("writeIndex", gitWriteIndexSync(...this.#newIndexArgs(from)))) === null ? null : true;
  }

  /**
   * Brings the work tree and its index to `tree`, the id of a tree, or of a commit or a tag leading to one, as
   * `git read-tree --reset -u` does: **it overwrites and deletes files.** Every file the index lists becomes the
   * tree's, whatever was done to it, or is deleted where the tree has none, with each folder that leaves empty; but
   * one marked skip-worktree that is the tree's by the index is left as it is: a change of it stays. HEAD and the
   * other refs stay: move them yourself.
   *
   * A file the index does not list, ignored or not, is never changed or deleted, nor is anything outside the work tree
   * or in `.git` but the index: nothing is written through a link. Where such a file is in the way of one of the
   * tree's, the answer is `null`, though git would delete it; so it is of a file or a link put where the index lists a
   * submodule, in the way or not.
   *
   * `null` is for git to do: nothing was changed. It is the answer for a file to write by a `filter` whose `smudge` or
   * `process` {@link GitRepositoryOptions.filters} does not let start (or a `clean`, where that alone tells whether
   * the file changed), or that is `required` and has neither, `core.fileMode` or `core.symlinks` false,
   * `core.ignoreStat`, `index.maxPathLen`, a sparse checkout, a hook `post-index-change`, a submodule, or a folder
   * holding one, that becomes a file, any under `submodule.recurse`, a changed file marked assume-unchanged or
   * skip-worktree that is to become another or to go (git refuses it), a replaced object, one gone that a partial
   * clone may fetch, a repository inside a folder to write in, and names git refuses or that may be one file on disk
   * (on macOS any name that is not ASCII); where `root` is below the work tree's top, or not the top the config names;
   * and on Windows.
   *
   * A file the tree does not have that the system will not delete stays, untracked, and the call goes on, as git's.
   *
   * It is for a repository the caller has just made, such as a test's fixture. No other program may change the work
   * tree meanwhile, and no write waits for the disk. A process that ends meanwhile, by a signal or `process.exit()`,
   * leaves `.git/index.lock`, as any writer killed: delete it. A worker thread that ends leaves none.
   * @throws TypeError, before anything is changed, where `tree` is no tree of the repository.
   * @throws Error with the `code` `"EEXIST"`, before anything is changed, where the index is locked, `"ENOENT"` where
   *  its folder is not there; with the system's where a file cannot be written half way: as with git, the files done so
   *  far stay so under the index of before, and git's own `read-tree --reset -u` finishes the work.
   * @throws Error with the `code` `"EIO"`, half way too, where a filter that is `required` fails, or the `process` of
   *  any breaks git's protocol: git fails there as well.
   * @throws GitRepositoryDamagedError where the index, or the store of an object it reads, is damaged (as
   *  {@link GitRepositoryDamagedError} lists), an object the tree names that is gone too: before anything is changed,
   *  but for a blob in a pack whose head alone reads, met half way.
   */
  public async resetWorkTree(tree: string): Promise<true | null> {
    return wrote(this.#told("resetWorkTree", await this.#ask(gitReset, treeId(tree)))) === null ? null : true;
  }

  /** {@link resetWorkTree} on the JS thread. */
  public resetWorkTreeSync(tree: string): true | null {
    return wrote(this.#told("resetWorkTree", this.#askSync(gitResetSync, treeId(tree)))) === null ? null : true;
  }

  /**
   * The entries of the tree `revision` is or leads to, byte for byte as `git ls-tree --full-tree -z` prints them:
   * `<mode> <type> <id>\t<path>`, each ended by a NUL. `null` as {@link resolve}, and where the revision leads to no
   * tree, an object is missing, a tree lies deeper than `core.maxTreeDepth` (2048 by default) allows, or a
   * name in `folders` is empty, or leads out of the work tree by `..` or as an absolute name, whatever names come
   * beside it.
   * @throws TypeError when `revision` is no string, or `folders` no array of strings.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async tree(revision: string, options?: GitTreeOptions): Promise<Buffer | null> {
    return this.#told("tree", await gitTree(...this.#treeArgs(revision, options)));
  }

  /** {@link tree} on the JS thread. */
  public treeSync(revision: string, options?: GitTreeOptions): Buffer | null {
    return this.#told("tree", gitTreeSync(...this.#treeArgs(revision, options)));
  }

  /**
   * The ids of the best common ancestors of two commits, as `git merge-base --all` tells them: the newest first, empty
   * where the two share no history. `null` as {@link resolve}, and where one leads to no commit or a commit on the way
   * is missing.
   * @throws TypeError when `left` or `right` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async mergeBases(left: string, right: string): Promise<string[] | null> {
    return linesOf(this.#told("mergeBases", await gitMergeBases(this.#native, left, right)));
  }

  /** {@link mergeBases} on the JS thread. */
  public mergeBasesSync(left: string, right: string): string[] | null {
    return linesOf(this.#told("mergeBases", gitMergeBasesSync(this.#native, left, right)));
  }

  /**
   * The tree a merge of `theirs` into `ours` gives, as `git merge-tree --write-tree` works it out, and the paths in
   * conflict. No ref, index or file of the work tree changes. The tree's id may name no object of the repository, as
   * nothing is written unless `write` asks for it.
   *
   * `ours` and `theirs` are each a commit, by any name {@link resolve} takes (a branch, an id, `HEAD~2`; one starting
   * with a dash too), merged from their merge base. With `base` the merge starts from that, and each of the three may
   * be a tree as well. Where a text conflicts, the tree has it with git's markers, labelled with the two names just as
   * they were given here.
   *
   * `null` as {@link resolve}, where git fails, and wherever git does more than merge texts:
   * - commits with several merge bases, or none;
   * - a file renamed on one side that the other side changed or deleted, or that lands on one it added, and one added
   *   in a folder the other side has no longer (a file merely renamed or moved is told);
   * - on both sides, a symlink, a submodule or a binary file changed, a file against a folder, or a file added with
   *   another mode;
   * - for a text both sides changed: a `merge` attribute that names a driver, `union` or `binary` too,
   *   `merge.default`, `merge.renormalize`, and `merge.conflictStyle` other than `merge` where it conflicts;
   * - a path in conflict that is no UTF-8;
   * - with `write`, a config {@link writeObjects} is `null` for, or a merged text of about 1 GiB or more;
   * - a tree git would refuse or write otherwise: out of order, a name twice, an entry of the null id, and a folder one
   *   side alone changed whose own entries have modes of old git (`100664`) or an empty folder.
   *
   * Below such a folder only what its side changed is read, and only where that side lacks a file or folder of the
   * base, as git goes there for one renamed: runs beside git found no other case.
   * @throws TypeError when `ours`, `theirs` or `base` is no string, `favor` is not `"theirs"`, or `write` is no
   *  boolean.
   * @throws Error with `write`, as {@link writeObjects} with the system's `code`, where a file cannot be written.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   *
   * @example
   * ```ts
   * const merged = await repository.mergeTree("main", "feature");
   * if (merged?.conflicts.length === 0) console.log("merges cleanly");
   * ```
   */
  public async mergeTree(ours: string, theirs: string, options?: GitMergeTreeOptions): Promise<GitMergedTree | null> {
    return mergedTreeOf(this.#told("mergeTree", await gitMergeTree(...this.#mergeTreeArgs(ours, theirs, options))));
  }

  /** {@link mergeTree} on the JS thread. */
  public mergeTreeSync(ours: string, theirs: string, options?: GitMergeTreeOptions): GitMergedTree | null {
    return mergedTreeOf(this.#told("mergeTree", gitMergeTreeSync(...this.#mergeTreeArgs(ours, theirs, options))));
  }

  /**
   * Whether `ancestor` is `commit` or one it descends from, as `git merge-base --is-ancestor` tells. `null` as
   * {@link mergeBases}.
   * @throws TypeError when `ancestor` or `commit` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async isAncestor(ancestor: string, commit: string): Promise<boolean | null> {
    return isOf(this.#told("isAncestor", await gitIsAncestor(this.#native, ancestor, commit)));
  }

  /** {@link isAncestor} on the JS thread. */
  public isAncestorSync(ancestor: string, commit: string): boolean | null {
    return isOf(this.#told("isAncestor", gitIsAncestorSync(this.#native, ancestor, commit)));
  }

  /**
   * How many commits each of two has that the other has not, as `git rev-list --left-right --count left...right` counts
   * them, exact too where a commit is dated before its parents. Without a commit-graph the whole history is read.
   * `null` as {@link mergeBases}.
   * @throws TypeError when `left` or `right` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async aheadBehind(left: string, right: string): Promise<GitAheadBehind | null> {
    return aheadBehindOf(this.#told("aheadBehind", await gitAheadBehind(this.#native, left, right)));
  }

  /** {@link aheadBehind} on the JS thread. */
  public aheadBehindSync(left: string, right: string): GitAheadBehind | null {
    return aheadBehindOf(this.#told("aheadBehind", gitAheadBehindSync(this.#native, left, right)));
  }

  /**
   * The ids of the commits `git log` shows, in its order; its `log.*`, `grep.*` and `i18n.*` config changes nothing but
   * by a value git refuses (the names `log.date` and `format.pretty` take are not judged). With `not`, exact as {@link
   * aheadBehind} is, and at its cost. `null` as {@link resolve}, and where a revision names nothing, a commit on the
   * way is missing, or `ancestryPath` has no commit in `not` to start from. `message` is searched as git does, in the
   * encoding of `i18n.logOutputEncoding`, else of `i18n.commitEncoding`, else UTF-8, by the whole config, the
   * system's where it is known (where not, as on Windows by default, it is `null` for a `message` or a commit past
   * ASCII, or a commit with an `encoding`): each message is converted to it from its commit's own by the system's
   * `iconv`. So it is `null` also where that config cannot be read or git refuses a value of it, where a commit's
   * `encoding` is empty and the one searched in is not UTF-8, and on Windows for one to convert otherwise than from
   * ISO-8859-1 to UTF-8.
   * @throws TypeError when `from` or `not` is neither a string nor an array of strings, or `maxParents`, `before` or
   *  `since` no number.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async log(options?: GitLogOptions): Promise<string[] | null> {
    return linesOf(this.#told("log", (await gitLog(...this.#logArgs("log", options, 0, 0))) as Buffer | null));
  }

  /** {@link log} on the JS thread. */
  public logSync(options?: GitLogOptions): string[] | null {
    return linesOf(this.#told("log", gitLogSync(...this.#logArgs("log", options, 0, 0)) as Buffer | null));
  }

  /**
   * The commits {@link log} gives, each with what `fields` names, by default the files it changed: these as
   * `git log --name-status -z --no-renames --ignore-submodules=untracked` tells them, or with `renames` `-M -l0`: of a
   * commit with no parent (one a shallow clone was cut at too) every file, added; of a merge none, but with
   * `firstParent` what differs from its first parent. Files are in the order of {@link diff}, by `diff.orderFile` too;
   * the rest of git's `log.*` and `diff.*` config changes nothing but by a value git refuses, in the user's files too.
   * They cost a {@link diff} of two trees for each commit given.
   *
   * `null` as {@link log}, and with the files where {@link diff} is by git's config or the files compared, and where a
   * commit given or its first parent is gone and the commit-graph has it. With the files a parent gone otherwise
   * throws, whatever the `limit`.
   *
   * @example
   * ```ts
   * const day = Date.now() - 86_400_000;
   * for (const { id, files } of (await repository.logRecords({ since: day, maxParents: 1 })) ?? []) {
   *   console.log(id, files.map((file) => `${file.status} ${file.path}`));
   * }
   * // The commit HEAD's history has of a tree, no file compared
   * const same = (await repository.logRecords({ fields: ["tree"] }))?.find((commit) => commit.tree === tree);
   * ```
   * @throws TypeError as {@link log}, and for `fields` that are no array of {@link GitLogField}.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async logRecords<F extends GitLogField = "files">(
    options?: GitLogRecordsOptions<F>,
  ): Promise<GitLogRecordOf<F>[] | null> {
    const fields = logFieldsOf(options);
    return logRecordsOf<F>(this.#told("logRecords", await gitLog(...this.#logRecordsArgs(options, fields))), fields);
  }

  /** {@link logRecords} on the JS thread. */
  public logRecordsSync<F extends GitLogField = "files">(
    options?: GitLogRecordsOptions<F>,
  ): GitLogRecordOf<F>[] | null {
    const fields = logFieldsOf(options);
    return logRecordsOf<F>(this.#told("logRecords", gitLogSync(...this.#logRecordsArgs(options, fields))), fields);
  }

  /**
   * The refs of {@link refList} whose commit is in the history of `revision`, as `git for-each-ref --merged` lists
   * them: a ref whose commit is missing is left out. `null` as {@link mergeBases}.
   * @throws TypeError when `revision` or `prefix` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async mergedInto(revision: string, options?: GitRefListOptions): Promise<GitRef[] | null> {
    const refs = this.#told("mergedInto", await gitMergedInto(this.#native, prefixOf(options), revision));
    return refListOf(refs !== null && refs.length <= constants.MAX_STRING_LENGTH ? refs.toString() : refs);
  }

  /** {@link mergedInto} on the JS thread. */
  public mergedIntoSync(revision: string, options?: GitRefListOptions): GitRef[] | null {
    const refs = this.#told("mergedInto", gitMergedIntoSync(this.#native, prefixOf(options), revision));
    return refListOf(refs !== null && refs.length <= constants.MAX_STRING_LENGTH ? refs.toString() : refs);
  }

  /**
   * The refs of {@link refList} whose commit is that of `revision` or descends from it, as `git for-each-ref
   * --contains` lists them: the other way round from {@link mergedInto}. A ref whose object is missing is left out, as
   * git does. `null` as {@link mergeBases}. One walk answers for all the refs.
   *
   * @example
   * ```ts
   * // Whether a branch, remote branch or tag holds the commit
   * const held = (await repository.refsContaining(id))?.some(({ name }) => /^refs\/(heads|remotes|tags)\//.test(name));
   * ```
   * @throws TypeError when `revision` or `prefix` is no string.
   * @throws GitRepositoryDamagedError where the store of an object it reads is damaged (as
   *  {@link GitRepositoryDamagedError} lists).
   */
  public async refsContaining(revision: string, options?: GitRefListOptions): Promise<GitRef[] | null> {
    const refs = this.#told("refsContaining", await gitRefsContaining(this.#native, prefixOf(options), revision));
    return refListOf(refs !== null && refs.length <= constants.MAX_STRING_LENGTH ? refs.toString() : refs);
  }

  /** {@link refsContaining} on the JS thread. */
  public refsContainingSync(revision: string, options?: GitRefListOptions): GitRef[] | null {
    const refs = this.#told("refsContaining", gitRefsContainingSync(this.#native, prefixOf(options), revision));
    return refListOf(refs !== null && refs.length <= constants.MAX_STRING_LENGTH ? refs.toString() : refs);
  }

  async #search(
    method: SearchMethod,
    texts: string | readonly string[],
    options: GitSearchOptions | undefined,
  ): Promise<Buffer | null> {
    const lines = method !== "search";
    const signal = options?.signal;
    if (!signal) {
      return this.#told(method, await gitSearch(this.#native, ...this.#searchArgs(texts, options, lines)));
    }
    const stop = new Uint8Array(1);
    const args = this.#searchArgs(texts, options, lines, stop);
    signal.throwIfAborted();
    const onAbort = () => {
      stop[0] = 1;
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const found = await gitSearch(this.#native, ...args);
      signal.throwIfAborted();
      return this.#told(method, found);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  #searchSync(
    method: SearchMethod,
    texts: string | readonly string[],
    options: GitSearchOptions | undefined,
  ): Buffer | null {
    const args = this.#searchArgs(texts, options, method !== "search");
    options?.signal?.throwIfAborted();
    return this.#told(method, gitSearchSync(this.#native, ...args));
  }

  #searchArgs(
    texts: string | readonly string[],
    options: GitSearchOptions | undefined,
    lines: boolean,
    stop?: Uint8Array,
  ): NativeGitSearchArgs {
    const [folders, pathspecs] = askedOf(options);
    const revision: unknown = options?.revision;
    if (revision !== undefined && typeof revision !== "string") {
      throw new TypeError("search: expected revision to be a string");
    }
    return [
      textsOf(texts),
      options?.index ?? false,
      options?.untracked ?? false,
      options?.words ?? false,
      options?.ignoreCase ?? false,
      !lines && (options?.binary ?? true),
      folders,
      pathspecs,
      stop,
      lines,
      options?.allTexts ?? false,
      revision,
    ];
  }

  #trackedArgs(options: GitTrackedOptions | undefined): NativeGitTrackedArgs {
    const [folders, pathspecs] = askedOf(options);
    const indexFile = options?.indexFile;
    return [
      indexFile === undefined ? undefined : toAbsPosix(indexFile),
      folders,
      options?.stage ?? false,
      options?.unchecked ?? false,
      pathspecs,
    ];
  }

  #untrackedArgs(options: GitUntrackedOptions | undefined): NativeGitUntrackedArgs {
    const [folders, pathspecs] = askedOf(options);
    const indexFile = options?.indexFile;
    return [
      indexFile === undefined ? undefined : toAbsPosix(indexFile),
      options?.excludeStandard ?? true,
      options?.ignored ?? false,
      options?.directory ?? false,
      folders,
      pathspecs,
    ];
  }

  #changesArgs(options: GitChangesOptions | undefined): NativeGitChangesArgs | null {
    const untracked = GIT_UNTRACKED_MODES.indexOf(options?.untracked ?? "normal");
    if (untracked < 0) {
      throw new TypeError(`changes: no such untracked: ${options?.untracked}`);
    }
    const [folders, pathspecs] = askedOf(options);
    const ignoreSubmodules = options?.ignoreSubmodules ?? undefined;
    if (ignoreSubmodules !== undefined && !GIT_IGNORE_SUBMODULES.includes(ignoreSubmodules)) {
      throw new TypeError(`changes: no such ignoreSubmodules: ${String(ignoreSubmodules)}`);
    }
    return [untracked, folders, options?.renames ?? false, pathspecs, options?.ignored ?? false, ignoreSubmodules];
  }

  #diffArgs(
    method: DiffMethod,
    options: (GitDiffOptions & GitDiffRecordsOptions) | undefined,
    format: number,
  ): NativeGitDiffArgs {
    const [folders, pathspecs] = askedOf(options);
    const from = options?.from;
    const to = options?.to;
    const mergeBase = options?.mergeBase ?? false;
    const side = diffSide(method, options ?? {});
    const filter = diffFilter(method, options?.filter ?? "");
    const revision = typeof to === "string" ? to : undefined;
    const added = options?.untracked ?? false;
    const apart = method === "diffRecords" && (options?.untrackedApart ?? false);
    if (apart && added === false) {
      throw new TypeError("diffRecords: untrackedApart takes untracked too");
    }
    const ignoreSubmodules = options?.ignoreSubmodules ?? undefined;
    if (ignoreSubmodules !== undefined && !GIT_DIFF_IGNORE_SUBMODULES.includes(ignoreSubmodules)) {
      throw new TypeError(`${method}: no such ignoreSubmodules: ${String(ignoreSubmodules)}`);
    }
    const algorithm = options?.algorithm ?? undefined;
    if (algorithm !== undefined && !GIT_DIFF_ALGORITHMS.includes(algorithm)) {
      throw new TypeError(`${method}: no such algorithm: ${String(algorithm)}`);
    }
    const untracked = typeof added === "boolean" ? added : (namesOf({ untracked: added }, "untracked") ?? false);
    const renames = options?.renames ?? false;
    const context = Math.min(0x7fffffff, Math.max(0, Math.trunc(numberOf(method, options, "context") ?? 3)));
    return [
      typeof from === "string" ? from : undefined,
      side,
      revision,
      mergeBase,
      untracked,
      format,
      filter,
      renames,
      folders,
      pathspecs,
      context,
      method === "diffRecords" && (options?.moved ?? false),
      method === "diff" && (options?.binary ?? false),
      patchPrefix(method, options, "srcPrefix", "a/"),
      patchPrefix(method, options, "dstPrefix", "b/"),
      apart,
      ignoreSubmodules,
      algorithm,
    ];
  }

  #shortIdArgs(revision: string, options: GitShortIdOptions | undefined): NativeGitShortIdArgs {
    if (typeof revision !== "string") {
      throw new TypeError(GIT_REVISION_REFUSAL);
    }
    return [revision, digitsOf(options)];
  }

  #newObjectsArgs(
    objects: readonly GitNewObject[],
    options: GitWriteObjectsOptions | undefined,
  ): NativeGitWriteObjects {
    const fresh = options?.fresh ?? false;
    if (typeof fresh !== "boolean") {
      throw new TypeError("writeObjects: fresh must be a boolean");
    }
    const types: number[] = [];
    const bodies: Uint8Array[] = [];
    for (const { type, data } of objects) {
      const at = `writeObjects: objects[${types.length}]`;
      const number = OBJECT_TYPES.indexOf(type);
      if (number < 1) {
        throw new TypeError(`${at} has no such type: ${String(type)}`);
      }
      if (!(data instanceof Uint8Array) || data.length > NEW_OBJECT_MAX) {
        throw new TypeError(`${at}: data must be a Uint8Array of at most 1 GiB`);
      }
      types.push(number);
      bodies.push(data);
    }
    // It would read as empty
    const gone = bodies.findIndex((body) => "detached" in body.buffer && body.buffer.detached === true);
    if (gone !== -1) {
      throw new TypeError(`writeObjects: objects[${gone}]: the buffer of data is detached`);
    }
    return [this.#native, types, bodies, fresh];
  }

  #newIndexArgs(from: string | readonly GitNewIndexEntry[]): NativeGitWriteIndex {
    if (typeof from === "string") {
      return [this.#native, from, null];
    }
    let listed = "";
    for (const { path, mode, id } of from) {
      if (typeof path !== "string" || typeof id !== "string" || path.includes("\0") || /[\0\t]/.test(id)) {
        throw new TypeError("writeIndex: path and id of an entry must be strings without a NUL, the id without a tab");
      }
      if (mode !== 0o100644 && mode !== 0o100755 && mode !== 0o120000 && mode !== 0o160000) {
        throw new TypeError(`writeIndex: a mode that is none of 100644, 100755, 120000 and 160000: '${path}'`);
      }
      listed += `${(mode as number).toString(8)} ${id}\t${path}\0`;
    }
    return [this.#native, null, listed];
  }

  #revisionsArgs(revisions: readonly string[]): NativeGitRevisions {
    if (!Array.isArray(revisions)) {
      throw new TypeError("expected revisions to be an array");
    }
    return [this.#native, revisions];
  }

  #treeArgs(revision: string, options: GitTreeOptions | undefined): NativeGitTree {
    const folders = namesOf(options, "folders");
    const recursive = options?.recursive ?? false;
    return [this.#native, revision, recursive, folders, options?.trees ?? false];
  }

  #mergeTreeArgs(ours: string, theirs: string, options: GitMergeTreeOptions | undefined): NativeGitMergeTree {
    const base: unknown = options?.base;
    if (base !== undefined && typeof base !== "string") {
      throw new TypeError(GIT_REVISION_REFUSAL);
    }
    const favor: unknown = options?.favor;
    if (favor !== undefined && favor !== "theirs") {
      throw new TypeError('mergeTree: favor must be "theirs"');
    }
    const write = options?.write ?? false;
    if (typeof write !== "boolean") {
      throw new TypeError("mergeTree: write must be a boolean");
    }
    return [this.#native, ours, theirs, base, favor === "theirs", write];
  }

  #logRecordsArgs(options: GitLogRecordsOptions<GitLogField> | undefined, fields: number): NativeGitLog {
    const names = (fields & LOG_FIELDS.files) === 0 ? 0 : options?.renames ? 2 : 1;
    return this.#logArgs("logRecords", options, names, fields & ~LOG_FIELDS.files);
  }

  #logArgs(method: string, options: GitLogOptions | undefined, names: number, fields: number): NativeGitLog {
    refusePath(options, "from");
    const maxParents = Math.trunc(numberOf(method, options, "maxParents") ?? -1);
    const before = numberOf(method, options, "before");
    const since = numberOf(method, options, "since");
    const limit = options?.limit === undefined ? -1 : Math.trunc(options.limit) || 0;
    return [
      this.#native,
      revisionsOf(options?.from ?? "HEAD"),
      revisionsOf(options?.not ?? []),
      options?.firstParent ?? false,
      limit < 0 ? undefined : Math.min(0xffffffff, limit),
      options?.message,
      maxParents < 0 ? undefined : Math.min(0xffffffff, maxParents),
      before === undefined ? undefined : Math.floor(before / 1000),
      since === undefined ? undefined : Math.floor(since / 1000),
      options?.ancestryPath ?? false,
      options?.boundary ?? false,
      names,
      fields,
    ];
  }
}
