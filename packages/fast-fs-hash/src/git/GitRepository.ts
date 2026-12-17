/**
 * A git repository read without a git process.
 *
 * @module
 */

import type {
  NativeGitConfigFiles,
  NativeGitDiffTreesArgs,
  NativeGitInfo,
  NativeGitRepository,
  NativeGitShortIdArgs,
  NativeGitTrackedArgs,
  NativeGitUntrackedArgs,
} from "../core/init-native";
import { binding } from "../core/init-native";
import { posixPaths, refusePath, rootOf, toAbsPosix } from "../core/utils";
import type { GitRepositoryEnv, GitVariables } from "./git-env";
import { gitRepositoryEnv } from "./git-env";
import type {
  GitConfigEntry,
  GitConfigOptions,
  GitDiffFormat,
  GitDiffTreesOptions,
  GitFileStatus,
  GitRef,
  GitRefListOptions,
  GitRepositoryInfo,
  GitRepositoryOptions,
  GitShortIdOptions,
  GitStatusOptions,
  GitTrackedOptions,
  GitUntrackedOptions,
  GitWorktree,
} from "./git-types";

const {
  gitRepositoryCreate,
  gitAttribute,
  gitAttributeSync,
  gitConfig,
  gitConfigSync,
  gitDiffTrees,
  gitDiffTreesSync,
  gitIgnored,
  gitIgnoredSync,
  gitInfo,
  gitInfoSync,
  gitRefList,
  gitRefListSync,
  gitRefs,
  gitRefsSync,
  gitShortId,
  gitShortIdSync,
  gitStatus,
  gitStatusSync,
  gitTracked,
  gitTrackedSync,
  gitUntracked,
  gitUntrackedSync,
  gitWorktrees,
  gitWorktreesSync,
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
];

/** GitDiffFormat by the native format code. */
const GIT_DIFF_FORMATS: readonly GitDiffFormat[] = ["raw", "name-only", "name-status"];

export const DEFAULT_PREFIX = "refs/";
const WORKTREE_FIELDS = 5;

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

/** A path asked about, the `/` at its end that makes it a folder's kept. */
function askedPath(path: string): string {
  const asked = toAbsPosix(path);
  const last = path.charCodeAt(path.length - 1);
  return last === 0x2f /* '/' */ || (!posixPaths && last === 0x5c) /* '\\' */ ? `${asked}/` : asked;
}

/** `options.folders`: a wrong type would silently stand for every folder. */
function foldersOf(
  options: { readonly folders?: readonly string[] | undefined } | undefined,
): readonly string[] | undefined {
  refusePath(options, "folders");
  const folders = options?.folders;
  if (folders !== undefined && !Array.isArray(folders)) {
    throw new TypeError("expected folders to be an array of names");
  }
  return folders;
}

function configFilesOf(options: GitConfigOptions | undefined): NativeGitConfigFiles {
  const local = options?.local;
  return local === "worktree" ? 2 : local ? 1 : 0;
}

/** The statuses a `--diff-filter` lists, empty for all; null where git's versions read it apart. */
function diffFilter(filter: string): string | null {
  if (!/^[ABCDMRTUX*]*$/i.test(filter)) {
    throw new TypeError(`diffTrees: no such filter: ${filter}`);
  }
  if (!/[a-z]/.test(filter)) {
    return filter;
  }
  return /[A-Z*]/.test(filter) ? null : "ABCDMRTUX".replace(new RegExp(`[${filter}]`, "gi"), "") || null;
}

/**
 * The git repository a folder is in, read without a git process: each method answers as the git command it names,
 * started in `root`, or `null` where git would fail or only git can tell, never a guess. Nothing is read before the
 * first call; where the repository is, its config and its ignore rules are kept, and read again once a file they came
 * from moved ({@link GitRepositoryOptions.revalidate}), so any number of calls may follow, at once too.
 *
 * Each method runs on the native thread pool; its `Sync` twin answers the same and blocks the JS thread.
 *
 * Every method answers `null` (for a list of paths, each of them `null` or `"unknown"`) where:
 * - `root` is no folder, git finds no repository from there, or the environment names one git refuses;
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`, a
 *   `refStorage` with a path);
 * - `GIT_COMMON_DIR` names another repository's, where git itself reads half of each.
 *
 * The methods on the work tree (`status`, `attribute`, `isIgnored`, `tracked`, `untracked`) also where there is none:
 * a bare repository, `root` in the git directory, or `core.worktree` putting it elsewhere than where its `.git` is. Of
 * the config `GIT_CONFIG_COUNT` hands git they follow none: a key of `core`, `extensions`, `include`, `includeIf`,
 * `sparse` or, for `status` and `attribute`, `attr` leaves them without an answer, as `GIT_CONFIG_PARAMETERS` does
 * (what `git -c` hands the commands it runs).
 *
 * A repository git refuses for its owner (`safe.directory`) or for being bare (`safe.bareRepository`) is read.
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
  #env: GitRepositoryEnv;
  #native: NativeGitRepository;

  /** @throws TypeError when a path is given in place of the options. */
  public constructor(options?: GitRepositoryOptions) {
    this.root = rootOf(options);
    this.#variables = options?.env;
    this.#revalidate = options?.revalidate ?? true;
    this.#env = gitRepositoryEnv(this.#variables ?? process.env);
    this.#native = gitRepositoryCreate(this.root, this.#env.native, this.#revalidate);
  }

  /** Forgets all that was read. No call sees by itself a change of the environment, of the `git` on its `PATH` and that
   *  one's system files, of a link in `GIT_CEILING_DIRECTORIES`, or a volume mounted between the work tree's top and
   *  `root`. Calls under way end on what they have. */
  public clear(): void {
    this.#env = gitRepositoryEnv(this.#variables ?? process.env);
    this.#native = gitRepositoryCreate(this.root, this.#env.native, this.#revalidate);
  }

  /** Where the repository is and what it is, as `git rev-parse` tells. */
  public async info(): Promise<GitRepositoryInfo | null> {
    return infoOf(await gitInfo(this.#native));
  }

  /** {@link info} on the JS thread. */
  public infoSync(): GitRepositoryInfo | null {
    return infoOf(gitInfoSync(this.#native));
  }

  /**
   * The state of each of `paths` (relative: against the working directory) against the index, in their order. Its
   * attributes are read only where git does not trust the file's stat, its content only where the size does not tell.
   * A path is spelled as `root` is: below another spelling of the work tree's top, as by a link, it is `"unknown"`.
   * Every path is, tracked ones too, where a config file cannot be read or parsed, or has an include only git can
   * follow.
   */
  public async status(paths: readonly string[], options?: GitStatusOptions): Promise<GitFileStatus[]> {
    const names = paths.map(toAbsPosix);
    return this.#env.attributesDecide
      ? names.map(() => "unknown")
      : statusesOf(await gitStatus(this.#native, names, options?.ignored ?? false));
  }

  /** {@link status} on the JS thread. */
  public statusSync(paths: readonly string[], options?: GitStatusOptions): GitFileStatus[] {
    const names = paths.map(toAbsPosix);
    return this.#env.attributesDecide
      ? names.map(() => "unknown")
      : statusesOf(gitStatusSync(this.#native, names, options?.ignored ?? false));
  }

  /**
   * The state of the attribute `name` for each of `paths` (relative: against the working directory; a path need not
   * exist, and is a folder's with a `/` at its end), as `git check-attr` prints it: `"set"`, `"unset"`,
   * `"unspecified"` or its value, macros expanded. `null` where only git can tell: a path outside the work tree, its
   * top too, an attribute git computes (`builtin_…`), a `.gitattributes` that is in the index and not on disk,
   * `attr.tree` or `GIT_ATTR_SOURCE`, or a `core.attributesFile` starting with `~user/` or `%(prefix)/`. On Windows
   * also where no line nearer than the system's attributes file decides, unless `GIT_ATTR_NOSYSTEM` is set: that file
   * is not looked for there. For every path where a config file cannot be read or parsed, or has an include only git
   * can follow.
   * @throws TypeError when `name` is no attribute name: letters, digits, `-`, `.` and `_`, not starting with `-`.
   */
  public async attribute(paths: readonly string[], name: string): Promise<(string | null)[]> {
    const decides = this.#env.attributesDecide;
    const states = await gitAttribute(this.#native, decides ? [] : paths.map(askedPath), name);
    return decides ? paths.map(() => null) : states;
  }

  /** {@link attribute} on the JS thread. */
  public attributeSync(paths: readonly string[], name: string): (string | null)[] {
    const decides = this.#env.attributesDecide;
    const states = gitAttributeSync(this.#native, decides ? [] : paths.map(askedPath), name);
    return decides ? paths.map(() => null) : states;
  }

  /**
   * Whether git's ignore rules (`.gitignore`, `info/exclude`, `core.excludesFile`) leave out each of `paths` (relative:
   * against the working directory), tracked or not, as `git check-ignore --no-index` tells; in a nested repository by
   * that one's rules. A path below an ignored folder is ignored too; one not on disk is taken for a file, and one given
   * with a `/` at its end for a folder, whatever is there. `null` outside the work tree, below a file, a symlink or a
   * `.git` that is no repository's, where an ignore file fails to be read, and for every path where a config file
   * cannot be read or parsed, or has an include only git can follow.
   */
  public async isIgnored(paths: readonly string[]): Promise<(boolean | null)[]> {
    const names = paths.map(askedPath);
    return this.#env.configDecides ? names.map(() => null) : ignoredOf(await gitIgnored(this.#native, names));
  }

  /** {@link isIgnored} on the JS thread. */
  public isIgnoredSync(paths: readonly string[]): (boolean | null)[] {
    const names = paths.map(askedPath);
    return this.#env.configDecides ? names.map(() => null) : ignoredOf(gitIgnoredSync(this.#native, names));
  }

  /**
   * The files in the index, byte for byte as `git ls-files -z` prints them at the top: names from there in byte order,
   * each ended by a NUL, an unmerged one once per stage, a submodule as one name. `null` also where the index cannot be
   * read, is split or sparse, or holds what this library does not know; a config file cannot be read or parsed, or has
   * an include only git can follow; or a name in `folders` is empty, absolute, or holds `.`, `..` or an empty part.
   *
   * @example
   * ```ts
   * const names = (await repository.tracked())?.toString().split("\0").slice(0, -1);
   * ```
   * @throws TypeError when `folders` is no array.
   */
  public async tracked(options?: GitTrackedOptions): Promise<Buffer | null> {
    const args = this.#trackedArgs(options);
    return args && gitTracked(this.#native, ...args);
  }

  /** {@link tracked} on the JS thread. */
  public trackedSync(options?: GitTrackedOptions): Buffer | null {
    const args = this.#trackedArgs(options);
    return args && gitTrackedSync(this.#native, ...args);
  }

  /**
   * The untracked entries, byte for byte as `git ls-files -z --others --exclude-standard` prints them at the top: names
   * from there in byte order, each ended by a NUL, a nested repository (and, with `directory`, an untracked folder)
   * ending in `/`. `null` as {@link tracked}, and where
   * - the index marks a `.gitignore` skip-worktree or, under `core.ignoreCase`, holds two names that differ only in
   *   case;
   * - a folder the walk enters cannot be read or, on Windows, is a junction;
   * - `ignored` is asked without `excludeStandard`, which git refuses;
   * - a name in `folders` is a symlink, is spelled otherwise than on disk or in the index, or lies in a submodule or in
   *   a folder git may list whole (a nested repository, an ignored one with `ignored` and `directory`).
   * @throws TypeError when `folders` is no array.
   */
  public async untracked(options?: GitUntrackedOptions): Promise<Buffer | null> {
    const args = this.#untrackedArgs(options);
    return args && gitUntracked(this.#native, ...args);
  }

  /** {@link untracked} on the JS thread. */
  public untrackedSync(options?: GitUntrackedOptions): Buffer | null {
    const args = this.#untrackedArgs(options);
    return args && gitUntrackedSync(this.#native, ...args);
  }

  /**
   * Every entry of the config in the order git reads them, as `git config --list` prints them: the system's, the user's
   * and the repository's files, what they include where it stands, then the entries of `GIT_CONFIG_COUNT`. A key set
   * several times is listed each time: git takes the last one of a single value. `null`, never a part of the list,
   * where
   * - a file cannot be parsed or read (but one of the user's own that it may not read), or holds a NUL; with `local`
   *   the repository has none;
   * - an include or an `includeIf` condition is one only git can follow: another user's home, `%(prefix)/`, a `gitdir:`
   *   that matches only the spelling of the folder, an `onbranch:` on a reftable repository, a condition only some
   *   versions know;
   * - no `git` on `PATH` tells where the system's file is, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` unset: never
   *   told on Windows;
   * - `core.bare` is no boolean, or `core.worktree` leads to no folder;
   * - the environment sets `GIT_CONFIG` or `GIT_CONFIG_PARAMETERS`, names a home or a config file by a relative path,
   *   or counts an include or a remote's URL;
   * - a key or a value is not valid UTF-8, which a string cannot hold.
   *
   * @example
   * ```ts
   * const name = (await repository.config())?.findLast(([key]) => key === "user.name")?.[1];
   * ```
   */
  public async config(options?: GitConfigOptions): Promise<GitConfigEntry[] | null> {
    const of = configFilesOf(options);
    const last = this.#configEntries();
    return last && listedConfig(of, await gitConfig(this.#native, of), last);
  }

  /** {@link config} on the JS thread. */
  public configSync(options?: GitConfigOptions): GitConfigEntry[] | null {
    const of = configFilesOf(options);
    const last = this.#configEntries();
    return last && listedConfig(of, gitConfigSync(this.#native, of), last);
  }

  /**
   * The ref each of `names` means to git, in their order, looked up as `git rev-parse` does: itself (`HEAD`,
   * `worktrees/NAME/HEAD`), then below `refs/`, `refs/tags/`, `refs/heads/` and `refs/remotes/`, then a remote's
   * `HEAD`; `@` is `HEAD`; a name that starts with `refs/` is that ref alone. A symbolic ref that leads to none (`HEAD`
   * of a new repository) is given, its `oid` `null`, where no other answers.
   *
   * A ref is `null` where there is none: for an object id, an expression (`main~2`), a name git refuses, or a ref that
   * holds no object id. The object is not looked for. The whole answer is `null` also where the repository's own config
   * file cannot be parsed, a file of the refs is damaged or cannot be read, a name is not valid UTF-8, or
   * `GIT_REFERENCE_BACKEND` is set.
   *
   * @example
   * ```ts
   * const [head, main] = (await repository.refs(["HEAD", "main"])) ?? [];
   * const branch = head?.target; // "refs/heads/main"; null: detached
   * const born = head?.oid != null; // false: no commit yet
   * ```
   */
  public async refs(names: readonly string[]): Promise<(GitRef | null)[] | null> {
    return this.#env.refsElsewhere ? null : refsOf(await gitRefs(this.#native, names));
  }

  /** {@link refs} on the JS thread. */
  public refsSync(names: readonly string[]): (GitRef | null)[] | null {
    return this.#env.refsElsewhere ? null : refsOf(gitRefsSync(this.#native, names));
  }

  /**
   * The refs at and below `options.prefix` as `git for-each-ref` lists them, in the byte order of their names. Left
   * out, as git does: a ref that holds no object id or a name git refuses, and a symbolic one that leads to none.
   * `HEAD` is not among them. `null` as {@link refs}.
   */
  public async refList(options?: GitRefListOptions): Promise<GitRef[] | null> {
    refusePath(options, "prefix");
    const prefix = options?.prefix ?? DEFAULT_PREFIX;
    return this.#env.refsElsewhere ? null : refListOf(await gitRefList(this.#native, prefix));
  }

  /** {@link refList} on the JS thread. */
  public refListSync(options?: GitRefListOptions): GitRef[] | null {
    refusePath(options, "prefix");
    const prefix = options?.prefix ?? DEFAULT_PREFIX;
    return this.#env.refsElsewhere ? null : refListOf(gitRefListSync(this.#native, prefix));
  }

  /**
   * The repository's work trees as `git worktree list --porcelain` tells them and in its order, the main one (or the
   * bare repository) first. `null` as {@link refs}, and where the order of two paths that differ in case hangs on a
   * `core.ignoreCase` the environment may set.
   */
  public async worktrees(): Promise<GitWorktree[] | null> {
    const { refsElsewhere, configDecides } = this.#env;
    return refsElsewhere ? null : worktreesOf(await gitWorktrees(this.#native, configDecides));
  }

  /** {@link worktrees} on the JS thread. */
  public worktreesSync(): GitWorktree[] | null {
    const { refsElsewhere, configDecides } = this.#env;
    return refsElsewhere ? null : worktreesOf(gitWorktreesSync(this.#native, configDecides));
  }

  /**
   * The files that differ between two trees, or between a tree and the index, byte for byte as
   * `git diff --raw --no-abbrev -z --no-renames --ignore-submodules=none <from> <to>` (`--cached <from>` for the index)
   * prints them at the top, in the order of their names; empty when nothing differs. Two trees cost what their change
   * costs, as folders equal on both sides are not read; the index is read whole. Git's `diff.*` config is not read.
   *
   * `null` also where
   * - `from` or `to` is not a full object id (a branch's name, a short id), or names no commit, tag or tree;
   * - an object is missing (a partial clone) or damaged, or one to be read, or the list itself, is over 512 MB;
   * - the repository replaces objects (`git replace`), unless the environment sets `GIT_NO_REPLACE_OBJECTS`, or that
   *   sets `GIT_REPLACE_REF_BASE`, `GIT_ATTR_SOURCE`, `GIT_BASENAME_FACTOR` or a relative `GIT_OBJECT_DIRECTORY`;
   * - `filter` holds letters of both cases, which git's versions read apart;
   * - a name in `folders` is empty, absolute, or holds `.`, `..` or `//`; on macOS, also one whose letters are apart
   *   from their accents, as git joins them;
   * - for the index: there is no work tree, or the index cannot be read;
   * - with `renames`, a file with CRLF line ends whose `diff` attribute {@link attribute} cannot tell, or names a
   *   driver. The scores are those of git 2.44 and later.
   *
   * @example
   * ```ts
   * const list = await repository.diffTrees({ from: before, to: after, format: "name-only" });
   * const changed = list?.toString().split("\0").slice(0, -1);
   * ```
   * @throws TypeError when `format` or a letter of `filter` is none git knows, `to` is no string, or `folders` is no
   *  array.
   */
  public async diffTrees(options: GitDiffTreesOptions): Promise<Buffer | null> {
    const args = this.#diffTreesArgs(options);
    return args && gitDiffTrees(this.#native, ...args);
  }

  /** {@link diffTrees} on the JS thread. */
  public diffTreesSync(options: GitDiffTreesOptions): Buffer | null {
    const args = this.#diffTreesArgs(options);
    return args && gitDiffTreesSync(this.#native, ...args);
  }

  /**
   * The full object id `id` as `git rev-parse --short` prints it, in lower case: its first digits, as many as
   * `core.abbrev` asks (unset: as git takes for the number of objects there are, 7 at least), and more while another
   * object of the repository starts with them. The object need not exist. `null` also where `id` is not a full object
   * id, the config cannot be read as {@link config} reads it, an objects folder cannot be read, or git's versions count
   * the objects apart.
   */
  public async shortId(id: string, options?: GitShortIdOptions): Promise<string | null> {
    const args = this.#shortIdArgs(id, options);
    const short = args && (await gitShortId(this.#native, ...args));
    return short && short.toString("latin1");
  }

  /** {@link shortId} on the JS thread. */
  public shortIdSync(id: string, options?: GitShortIdOptions): string | null {
    const args = this.#shortIdArgs(id, options);
    const short = args && gitShortIdSync(this.#native, ...args);
    return short && short.toString("latin1");
  }

  #configEntries(): readonly GitConfigEntry[] | null {
    return this.#env.configElsewhere ? null : this.#env.entries;
  }

  #trackedArgs(options: GitTrackedOptions | undefined): NativeGitTrackedArgs | null {
    const folders = foldersOf(options);
    if (this.#env.configDecides) {
      return null;
    }
    const indexFile = options?.indexFile;
    return [
      indexFile === undefined ? undefined : toAbsPosix(indexFile),
      folders,
      options?.stage ?? false,
      options?.unchecked ?? false,
    ];
  }

  #untrackedArgs(options: GitUntrackedOptions | undefined): NativeGitUntrackedArgs | null {
    const folders = foldersOf(options);
    if (this.#env.configDecides) {
      return null;
    }
    const indexFile = options?.indexFile;
    return [
      indexFile === undefined ? undefined : toAbsPosix(indexFile),
      options?.excludeStandard ?? true,
      options?.ignored ?? false,
      options?.directory ?? false,
      folders,
    ];
  }

  #diffTreesArgs(options: GitDiffTreesOptions): NativeGitDiffTreesArgs | null {
    const format = GIT_DIFF_FORMATS.indexOf(options.format ?? "raw");
    if (format < 0) {
      throw new TypeError(`diffTrees: no such format: ${options.format}`);
    }
    if (typeof (options.to ?? "") !== "string") {
      throw new TypeError("diffTrees: to must be a string");
    }
    const filter = diffFilter(options.filter ?? "");
    const folders = foldersOf(options);
    const { objectsElsewhere, replaced, attributesDecide } = this.#env;
    if (objectsElsewhere || filter === null) {
      return null;
    }
    return [
      options.from,
      options.to ?? undefined,
      format,
      filter,
      options.renames ?? false,
      folders,
      replaced,
      !attributesDecide,
    ];
  }

  #shortIdArgs(id: string, options: GitShortIdOptions | undefined): NativeGitShortIdArgs | null {
    const length = options?.length;
    const entries = this.#configEntries();
    if (this.#env.objectsElsewhere || entries === null) {
      return null;
    }
    const abbrevs = entries.filter(([key]) => key === "core.abbrev").map(([, value]) => value ?? "");
    return [id, length === undefined ? 0 : Math.min(64, Math.max(4, Math.trunc(length) || 0)), abbrevs];
  }
}

/** The files' entries, then the environment's `last` where every file is listed. */
function listedConfig(
  of: NativeGitConfigFiles,
  entries: GitConfigEntry[] | null,
  last: readonly GitConfigEntry[],
): GitConfigEntry[] | null {
  if (of === 0) {
    entries?.push(...last);
  }
  return entries;
}
