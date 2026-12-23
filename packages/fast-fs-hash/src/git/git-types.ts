/**
 * The option and result types of {@link GitRepository}.
 *
 * @module
 */

/** What {@link GitRepository} is made of. */
export interface GitRepositoryOptions {
  /** A folder of the repository (relative: against the working directory), in its work tree or its git directory: the
   *  one git would be started in. Default the working directory. */
  root?: string | undefined;
  /** The environment git would run with, read as the object is made and at {@link GitRepository.clear}; what a
   *  filter's program gets of it, as the first one is needed after that, or at the first `blobIds` or `resetWorkTree`
   *  where the config names one. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Whether each call looks on disk whether what the object keeps still holds, and reads again what does not. `false`,
   *  for many questions on one moment, never one before the object was made: it stays as first read until
   *  {@link GitRepository.clear}, but for what an object on the same `root` and environment, which shares what it
   *  keeps, read since, never older, and for the ignore files, read again after a `clear()` of any object on the same
   *  work tree, or once a `Watcher` on it, in any thread, found one changed: then each is checked as it is next
   *  needed, one the `Watcher` does not watch too. Default `true`.
   *
   *  Kept are where the repository is, or that there is none; its config, where git's system one is by a first call
   *  alone until a `clear()`, with `true` or in a new object too; and, as {@link GitRepository.isIgnored},
   *  {@link GitRepository.status} with `ignored` and {@link GitRepository.untracked} need them, the ignore files of
   *  each folder on the way to a path, of the path itself asked as a folder (`x/`), and what that folder is, which grow
   *  with the folders asked about, to a bound when `true`. Read at each call in both cases: the index, the refs, the
   *  objects, the attributes files and any other path asked about. On POSIX a read that failed for the moment, as with
   *  no file descriptor left, is never kept: the next call asks again. */
  revalidate?: boolean | undefined;
  /** Whether a file under a `filter` attribute may be told by the program git's config names for it,
   *  `filter.<name>.clean` or `filter.<name>.process`, started as git starts it (gitattributes(5)): as the user, in
   *  the work tree's top, with {@link env} and this process's stderr. Nothing else is ever started but what the next
   *  paragraph says: no diff driver, `textconv` or hook. Default `false`: no program is started, and a touched file
   *  under such a filter has no answer, `"unknown"`, a `null` of its own (`blobIds`) or one for the whole call. One of
   *  Git LFS is told without its program in both cases, unless only that can tell it.
   *
   *  **It starts smudge filters too**, not only those that tell whether a file changed:
   *  {@link GitRepository.resetWorkTree} runs `filter.<name>.smudge` once for each file it writes, or one `process` for
   *  them all. One that fails leaves the file as the repository has it; where `filter.<name>.required` is set, or a
   *  `process` breaks git's protocol, the call ends there with an error of the code `"EIO"`, the files before it
   *  written. A process ended meanwhile, by a signal or `process.exit()`, leaves `.git/index.lock`: delete it.
   *
   *  Only `true` turns them on, and nothing in git's config does: a repository's own can name any command. git, and
   *  this, take no config of a repository another user owns (`safe.directory`), but one unpacked or copied as your own
   *  would run what its `.git/config` says: give `true` for a repository you trust alone. git itself runs these
   *  programs, so in one you do not trust leave an `"unknown"` or `null` as it is: asking git for the answer would
   *  start them.
   *
   *  On Windows none is started, as by `false`. The object's own: another on the same repository that may start them
   *  does not make this one start any.
   *
   *  To tell a file, one is started only where git would, for a file whose stat the index does not settle (for
   *  `blobIds`, which asks no index, for each): once a call, unless the file changes meanwhile or what the programs
   *  gave the call passes 64 MiB. One run of a `process` serves the call's files and ends with it. One that fails
   *  there leaves the file as it is on disk; where `filter.<name>.required` is set the file, or the whole call, has no
   *  answer. What git asks only to refresh its index, its answer already given, is not asked: where that alone fails,
   *  git ends with an error and this answers.
   *
   *  `null` too for a diff or changes where a `process` gives up (`status=abort`) and a file it had converted was
   *  compared by likeness for a rename, or is too long to be kept: git reads such a file again, as it is.
   *
   *  A program that hangs hangs the call, as it does git; a `Sync` method waits for it on the JS thread, another on one
   *  of the native pool's, at most 32, which everything else here shares. One that still runs at `process.exit()` may
   *  outlive the process. */
  filters?: boolean | undefined;
  /** Told of each call that answers `null` as a whole, on the JS thread just before it does: the method's name, the
   *  same for its `Sync` twin, and the reason. Not of one path or revision without an answer in a list of others.
   *
   *  The reason starts with what stands in the way: `config` (then the key, where one is known, as
   *  `git config --list` spells it), `env`,
   *  `hook`, `repository`, `root`, `index`, `object`, `tree`, `submodule`, `name`, `attribute`, `file`, `folder`,
   *  `in the way` or `platform`, as in `"config core.filemode"`, `"attribute filter a.bin"` or
   *  `"in the way src/new.ts"`. It is for a person or a log: what follows the first word may change in any release. It
   *  is `"unknown"`, never a guess, where the call cannot tell; for now that is every method but
   *  {@link GitRepository.writeIndex}, {@link GitRepository.resetWorkTree} and, for the config it writes by,
   *  {@link GitRepository.writeObjects} and {@link GitRepository.mergeTree} with `write`.
   *
   *  What it throws, or a promise it returns rejects with, changes nothing of the answer: it is given to
   *  `process.emitWarning`. Not set, no reason is made. */
  onNull?: ((method: string, reason: string) => void) | undefined;
}

/** Where a repository is, as `git rev-parse` tells it: absolute, links followed, `/`-separated on Windows too. */
export interface GitRepositoryInfo {
  /** The top folder of the work tree, there or not where `GIT_WORK_TREE` or an absolute `core.worktree` names it;
   *  `null`: none, as in a bare repository or asked inside a git directory. */
  readonly top: string | null;
  /** The work tree's own git directory: its `HEAD`, its index. */
  readonly gitDir: string;
  /** The one a main work tree and its linked ones share; `gitDir` but in a linked one, or where `GIT_COMMON_DIR` leads
   *  to another. */
  readonly commonDir: string;
  /** `git rev-parse --is-bare-repository`: a repository with no work tree. */
  readonly bare: boolean;
  /** What its object ids are. */
  readonly objectFormat: "sha1" | "sha256";
}

/**
 * A file's or a folder's state against its work tree's git index, as `git diff` (the work tree against the index) and
 * `git ls-files --others` tell it:
 * - `"clean"`: its content and mode are the index's, or git does not compare it: marked assume-unchanged, or
 *   skip-worktree but, in a sparse checkout, for a file that is on disk.
 * - `"modified"`: other content, another type (a file now a symlink, a FIFO or a repository with a commit) or, with
 *   `core.fileMode`, another executable bit; a submodule with another commit checked out or any change in it, untracked
 *   files too, whatever the config has git pass over.
 * - `"added"`: added with `git add -N` (intent to add).
 * - `"deleted"`: in the index, gone from disk (or, but for a submodule, a folder now that is no repository with a
 *   commit; or behind a folder that is now a symlink).
 * - `"untracked"`: not in the index; ignored or not, unless {@link GitStatusOptions.ignored} tells them apart. A folder
 *   with no entry below it (the top too) that holds such a file at any depth, or that is or holds another repository,
 *   whatever `status.showUntrackedFiles` is.
 * - `"ignored"`: not in the index and left out by git's ignore rules, only with {@link GitStatusOptions.ignored}. A
 *   folder where they leave out every file it holds, itself ignored or not, as `git status --ignored` lists it.
 * - `"unmerged"`: a conflict, as `git status` has it: whatever is on disk, where a `filter` fails too.
 * - `"tracked"`: anything but a file (a folder, the top too, a symlink, a FIFO) or a path gone, entries below it
 *   (`git ls-files`).
 * - `"absent"`: neither on disk nor in the index, nor below a submodule or a sparse index's folder: its name or a
 *   folder on its way is missing, or a file is on its way; `git status` lists nothing and `git ls-files` matches
 *   nothing. Ignored or not, in a nested repository, in `.git` or asked as a folder (`x/`) alike. A folder on disk too
 *   where git finds no file in it, ignored or not: it is empty, or holds nothing but such folders, FIFOs and sockets.
 * - `"unknown"`: only git can tell. Outside the work tree, in another repository the index has no file of; a submodule
 *   git fails on; below a folder a sparse index holds as one entry whose tree cannot be read here (`tracked()` says
 *   where); a FIFO with no entry below it; in a folder the user may not enter or, for a file there not in the index,
 *   may not list, or a folder with no file but in such ones; a folder that holds a repository git fails on, met before
 *   a file that decides; on Windows a junction; a file that changes at each of three reads; the index, or what decides
 *   the file's attributes, cannot be read; or git fails on a touched file, as where the program of a `filter` with
 *   `required` fails on it, or converts it by what is not worked out here:
 *   - a `filter` with a command, on Windows or without {@link GitRepositoryOptions.filters}: but Git LFS's own
 *     (`git-lfs filter-process`, `git-lfs clean -- %f`) with `git-lfs` on `PATH`, no `lfs.extension.*` configured,
 *     and a file that is not under 1,024 bytes, naming Git LFS and no pointer;
 *   - any `filter` where the system's config is not known ({@link GitRepository.config}): on Windows, or by a `git` on
 *     `PATH` that does not tell it, unless `GIT_CONFIG_NOSYSTEM` or `GIT_CONFIG_SYSTEM` is set;
 *   - a `working-tree-encoding` on Windows;
 *   - on Windows, that config not known, CRLF line ends while `core.autocrlf` is set nowhere else.
 */
export type GitFileStatus =
  | "clean"
  | "modified"
  | "added"
  | "deleted"
  | "untracked"
  | "ignored"
  | "unmerged"
  | "tracked"
  | "absent"
  | "unknown";

/** Options for {@link GitRepository.status}. */
export interface GitStatusOptions {
  /**
   * Answer `"ignored"`, not `"untracked"`, for an untracked file the rules of `.gitignore`, `info/exclude` and
   * `core.excludesFile` leave out, as `git status --ignored` marks it. One below an ignored folder is ignored too; a
   * tracked file keeps its own state, whatever the rules say. A folder with nothing tracked in it is ignored where all
   * it holds is: read to its first file where the rules leave out the folder itself, else to the first file they do not
   * leave out, or its end. Default `false`: read to its first file.
   *
   * A `.gitignore` marked skip-worktree that is not on disk is read from the index, as git reads it. An untracked file
   * answers `"unknown"` where only git can tell its rules: such a `.gitignore` above it cannot be read there; its name
   * is not ASCII under `core.precomposeUnicode`; or {@link GitRepository.isIgnored} answers `null` for it.
   */
  ignored?: boolean | undefined;
}

/** Options for {@link GitRepository.tracked}. */
export interface GitTrackedOptions {
  /** The index to read in place of the work tree's own, as `GIT_INDEX_FILE` names one (relative: against the working
   *  directory). One that does not exist holds nothing, as git reads it. */
  indexFile?: string | undefined;
  /** Folders to list, literal names from the work tree's top or absolute ones in it (`"packages/a"`, `/`-separated;
   *  `.`, `..` and empty parts taken off as git does), as the index spells them. A name that is a tracked file is
   *  listed too, unless it ends in `/`. None (`[]`) lists nothing. Default everything. */
  folders?: readonly string[] | undefined;
  /** Git's pathspecs, what comes after `--` in `git ls-files`, each as git takes it (`"*.ts"`, `":(glob)src/**"`,
   *  `":(exclude)*.lock"`), from the work tree's top. Excluded ones alone leave all the rest; none (`[]`) is
   *  everything. Not beside `folders`. Default everything. See {@link GitRepository.tracked} for what has no answer. */
  pathspecs?: readonly string[] | undefined;
  /** `-s`: each name after its entry's mode, object id and stage (`"100644 <id> 0\t<name>"`). Default `false`. */
  stage?: boolean | undefined;
  /** Only the entries git status compares with nothing on disk, which `git ls-files -v` tags with a lower-case letter
   *  or `S`: marked assume-unchanged, or skip-worktree but, in a sparse checkout, for a file that is on disk (each one
   *  marked is looked for there, unless `sparse.expectFilesOutsideOfPatterns` is true); `null` with no work tree.
   *  Default `false`. */
  unchecked?: boolean | undefined;
}

/** Options for {@link GitRepository.search}. */
export interface GitSearchOptions {
  /** `--cached`: what the index holds, in place of the work tree's files. Not beside `untracked`. Default `false`. */
  index?: boolean | undefined;
  /** `--untracked`: the untracked files too, as {@link GitRepository.untracked} lists them. The tracked ones are those
   *  named without it, where git leaves out the ones an ignore rule matches. Default `false`. */
  untracked?: boolean | undefined;
  /** A commit, or an annotated tag of one (`"HEAD"`): its files, whatever the index and the disk have since, named
   *  from the top without the `HEAD:` git puts before each, as every other name here is. Their `diff` attributes are
   *  those of the `.gitattributes` on the disk, as git takes them. `null` where it names no commit (a tree's own id
   *  too), and beside `index` or `untracked`, which git refuses. Default: none. */
  revision?: string | undefined;
  /** `-w`: only as whole words, with no ASCII letter, digit or `_` right before or after. Default `false`. */
  words?: boolean | undefined;
  /** `-i`: the case of ASCII letters does not count and, by the locale `LC_ALL`, `LC_CTYPE` or `LANG` of the
   *  repository's environment names, as git reads it, that of others: {@link GitRepository.search} tells which.
   *  Default `false`. */
  ignoreCase?: boolean | undefined;
  /** `--all-match`: only the files that hold each of the texts, on one line or on several; a text of several lines
   *  is several texts. {@link GitRepository.searchLines} gives every line of theirs that holds one. Default
   *  `false`. */
  allTexts?: boolean | undefined;
  /** `false` is `-I`: a file git takes for binary, by its `diff` attribute or a NUL near its start, is left out.
   *  Default `true`. */
  binary?: boolean | undefined;
  /** As {@link GitTrackedOptions.folders}. */
  folders?: readonly string[] | undefined;
  /** As {@link GitTrackedOptions.pathspecs}. */
  pathspecs?: readonly string[] | undefined;
  /** Stops the search, between two files: the promise then rejects with its reason. */
  signal?: AbortSignal | null | undefined;
}

/** Options for {@link GitRepository.searchLines}: a binary file is always left out. */
export type GitSearchLinesOptions = Omit<GitSearchOptions, "binary">;

/** A line {@link GitRepository.searchLineRecords} gives. */
export interface GitSearchLine {
  /** Its file's name: from the top, `/`-separated, never quoted, U+FFFD for a byte that is no UTF-8. */
  readonly path: string;
  /** Its number, from 1. */
  readonly line: number;
  /** The line without the `\n` it ends in, a `\r` before that kept; U+FFFD for a byte that is no UTF-8. */
  readonly text: string;
}

/** Options for {@link GitRepository.untracked}. */
export interface GitUntrackedOptions {
  /** The index to read in place of the work tree's own, as `GIT_INDEX_FILE` names one (relative: against the working
   *  directory). One that does not exist holds nothing, as git reads it. */
  indexFile?: string | undefined;
  /** `--exclude-standard`: the rules of `.gitignore`, `info/exclude` and `core.excludesFile` leave entries out. A
   *  relative `core.excludesFile` is, as for `git ls-files`, from the folder git is started in: the work tree's top
   *  where that holds the repository's root, else the root. Default `true`. */
  excludeStandard?: boolean | undefined;
  /** `--ignored`: the entries those rules leave out, in place of the others. Default `false`. */
  ignored?: boolean | undefined;
  /** `--directory`: an untracked folder is one entry, its name ending in `/`. Default `false`. */
  directory?: boolean | undefined;
  /** Folders to list, literal names from the work tree's top or absolute ones in it (`"packages/a"`, `/`-separated;
   *  `.`, `..` and empty parts taken off as git does). A name that is an untracked file is listed too, unless it ends
   *  in `/`. As git does, with `ignored` and `directory` an ignored folder whose name is the start of one of these or
   *  starts with one is listed too, but for a nested repository not asked for whole, `ig` beside `ig/w` not counting
   *  (as git 2.98). None (`[]`) lists nothing. Default everything. */
  folders?: readonly string[] | undefined;
  /** Git's pathspecs, what comes after `--` in `git ls-files`, each as git takes it (`"*.ts"`, `":(glob)src/**"`,
   *  `":(exclude)*.lock"`), from the work tree's top. Excluded ones alone leave all the rest; none (`[]`) is
   *  everything. Not beside `folders`. Default everything. See {@link GitRepository.untracked} for what has no
   *  answer. */
  pathspecs?: readonly string[] | undefined;
}

/** Which untracked files {@link GitRepository.changes} lists, as git's `--untracked-files`: each, an untracked folder
 *  as one entry, or none. */
export type GitUntrackedMode = "all" | "normal" | "no";

/** What {@link GitRepository.changes} passes over in a submodule, as git's `--ignore-submodules`: nothing, its own
 *  untracked files, or all but another commit checked out. */
export type GitIgnoreSubmodules = "none" | "untracked" | "dirty";

/** What {@link GitRepository.diff} passes over in a submodule: as {@link GitIgnoreSubmodules}, or `"all"`, any change of
 *  one, added and deleted too, but where the index or a revision has a file made a submodule or the reverse. */
export type GitDiffIgnoreSubmodules = GitIgnoreSubmodules | "all";

/** Options for {@link GitRepository.changes}. */
export interface GitChangesOptions {
  /** Default `"normal"`, git's own: `status.showUntrackedFiles` changes nothing but by a value git refuses. */
  untracked?: GitUntrackedMode | undefined;
  /** `--ignored=matching`: after the untracked files, `!! name` for each file and folder an ignore rule matches, a
   *  folder as one entry (`!! dist/`), whether `untracked` is `"all"` or `"normal"`: one in an untracked folder too.
   *  `null` with `"no"`, which git refuses. Default `false`. */
  ignored?: boolean | undefined;
  /** `--ignore-submodules`, for every submodule, in place of `diff.ignoreSubmodules`, `submodule.NAME.ignore` and
   *  `.gitmodules`. `"none"` tells one with untracked files of its own with `untracked: "no"` too, where git by itself
   *  passes over it unless `submodule.NAME.ignore` or `.gitmodules` is `none`, but for one whose own
   *  `status.showUntrackedFiles` is `no`. Default: as those say. */
  ignoreSubmodules?: GitIgnoreSubmodules | undefined;
  /** Files and folders to compare, literal names from the work tree's top or absolute ones in it (`"packages/a"`,
   *  `/`-separated; `.`, `..` and empty parts taken off as git does). None (`[]`) compares nothing. Default
   *  everything. */
  folders?: readonly string[] | undefined;
  /** Git's pathspecs, what comes after `--` in `git status`, each as git takes it (`"*.ts"`, `":(glob)src/**"`,
   *  `":(exclude)*.lock"`), from the work tree's top. Excluded ones alone leave all the rest; none (`[]`) is
   *  everything. Not beside `folders`. Default everything. See {@link GitRepository.changes} for what has no answer,
   *  and for a sparse index. */
  pathspecs?: readonly string[] | undefined;
  /** `true`: the renames `git status` finds without being asked, as `status.renames`, else `diff.renames`, and the
   *  same two's `renameLimit` have it: none under `false`, copies too under `copies`. An entry renamed (`R`) or copied
   *  (`C`) has one more name and NUL after its own: what it was. Default `false`, `--no-renames`, where these
   *  change nothing but by a value git refuses. */
  renames?: boolean | undefined;
}

/** Options for {@link GitRepository.config}. */
export interface GitConfigOptions {
  /** `true`: only the entries of the repository's own config file (a linked worktree's main repository's) and of the
   *  files it includes, as `git config --local --includes`. `"worktree"`: then those of the work tree's
   *  `config.worktree` too, where git reads it. Default false: the system's and the user's files too. */
  local?: boolean | "worktree" | undefined;
}

/** One entry of git's config: the key, its section and name in lower case and its subsection as written
 *  (`branch.Main.remote`), and the value, `null` for a key written with no `=` (git takes it for true). */
export type GitConfigEntry = [key: string, value: string | null];

/** Options for {@link GitRepository.refList}. */
export interface GitRefListOptions {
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
  /** It is a bare repository's own entry, with no work tree. */
  readonly bare: boolean;
  /** Its `HEAD` names a commit, not a branch. */
  readonly detached: boolean;
  /** Why it is locked, empty when no reason was given; `null`: it is not. */
  readonly locked: string | null;
  /** Its folder is gone and it is not locked: `git worktree prune` would forget it. */
  readonly prunable: boolean;
}

/** How {@link GitRepository.diff} lists a change, each field ended by a NUL, but in `"patch"`, as `git diff -z` prints:
 *  - `"raw"`: `:<mode> <mode> <id> <id> <status>`, the ids in full, then the name (`--raw --no-abbrev`);
 *  - `"name-only"`: the name;
 *  - `"name-status"`: the status, then the name;
 *  - `"numstat"`: the lines added and removed, `-` and `-` for a binary file, then the name, or an empty field, the old
 *    name and the new one (`--numstat`);
 *  - `"raw-numstat"`: every `"raw"` change, then every `"numstat"` one (`--raw --numstat`);
 *  - `"hunks"`: each `"name-status"` change, then a line for each hunk as `git diff -U0 --inter-hunk-context=0`
 *    heads it, up to the function name: `@@ -<start>[,<count>] +<start>[,<count>] @@\n`. None for a binary file, a
 *    mode alone or an unmerged one in the index; a type change has those of the old file deleted, then of the new one
 *    added;
 *  - `"patch"`: the text of `git diff -p`, with {@link GitDiffOptions.context} lines around each change, which
 *    `git apply` takes, with `--unidiff-zero` for a `context` of 0, but where a line of it is `Binary files <a> and
 *    <b> differ`: none is with {@link GitDiffOptions.binary}. {@link GitRepository.diff} has the whole command: how the
 *    user's config has git show a patch changes nothing in it. */
export type GitDiffFormat = "raw" | "name-only" | "name-status" | "numstat" | "raw-numstat" | "hunks" | "patch";

/** How {@link GitRepository.diff} finds the lines that changed, as git's `--diff-algorithm`. */
export type GitDiffAlgorithm = "myers" | "minimal" | "patience" | "histogram";

/** Options for {@link GitRepository.diff}. */
export interface GitDiffOptions {
  /** The old side: a revision, a commit's, a tag's or a tree's, or `{ index: true }`: the index against the work tree,
   *  as `git diff` with no revision, which takes no `to`, `mergeBase` or `untracked`. Default `"HEAD"`; where that has
   *  no commit yet, `to: { index: true }` without `mergeBase` lists all the index holds as added, and any other side
   *  has no answer. */
  from?: string | { readonly index: true } | undefined;
  /** `--merge-base`: the old side is the best common ancestor of `from` and of `to`, or `HEAD` where `to` is no
   *  revision. Default `false`. */
  mergeBase?: boolean | undefined;
  /** The new side: a revision, as `from`, or `{ index: true }`, what is staged, as `git diff --cached`. Default the
   *  work tree. */
  to?:
    | string
    | {
        /** The index is the new side. */
        readonly index: true;
      }
    | undefined;
  /** In the work tree: the files git neither tracks nor ignores are added ones, as after `git add --intent-to-add` of
   *  them, with no index written. A list, names as in `folders`: those of them that are or lie below one, `"."` for all
   *  and none for `[]`; a tracked name changes nothing, even one `git add` refuses, in an ignored folder. What
   *  `folders` or `pathspecs` leave out stays out. Not from `{ index: true }`. Default `false`. See
   *  {@link GitRepository.diff} for a name that has no answer. */
  untracked?: boolean | readonly string[] | undefined;
  /** Default `"raw"`. */
  format?: GitDiffFormat | undefined;
  /** `-U<n>`, for `"patch"` and {@link GitRepository.diffRecords} alone: how many unchanged lines are shown before and
   *  after each change, a fraction cut off; `Infinity`, the whole file, below 0, none. Default 3. */
  context?: number | undefined;
  /** `--diff-algorithm`: how the lines are paired, for the formats that count or show them and
   *  {@link GitRepository.diffRecords}, over `diff.algorithm` and over the `diff.<driver>.algorithm` of a file's own.
   *  Default: as those say, `"myers"` where none does. */
  algorithm?: GitDiffAlgorithm | undefined;
  /** `--binary`, for `"patch"` alone: a binary file's change with its data, which `git apply` and `git apply -R` take
   *  back; it is not byte for byte git's, see {@link GitRepository.diff}. Default `false`: one line tells it. */
  binary?: boolean | undefined;
  /** `--src-prefix`, for `"patch"` and the text of {@link GitRepository.diffRecords}: what stands before the old
   *  side's name in the lines that name both sides, quoted with it. The two names of a rename stand without it, as
   *  git's: a patch for the repository around this one is made without `renames`. The config's prefixes
   *  (`diff.noprefix` and the like) are not used, given or not. Default `"a/"`. */
  srcPrefix?: string | undefined;
  /** `--dst-prefix`: the new side's, as `srcPrefix`. Default `"b/"`. */
  dstPrefix?: string | undefined;
  /** `--ignore-submodules`, whatever the config says. Default `"untracked"`, git's own. */
  ignoreSubmodules?: GitDiffIgnoreSubmodules | undefined;
  /** `--diff-filter`: the status letters to list (`"AM"`) or, in lower case, to leave out (`"d"`), of those listed
   *  where both are given, as git 2.36 and later. With a `*`, every change when one of them is there, else nothing.
   *  Default every change. */
  filter?: string | undefined;
  /** `-M -l0`: a deleted and an added file at least half alike are one change, `R` and its score, the old name before
   *  the new one, however many files that compares: `diff.renameLimit` is not read. Default `false`. */
  renames?: boolean | undefined;
  /** Files and folders to list, literal names from the work tree's top or absolute ones in it (`"packages/a"`,
   *  `/`-separated; `.`, `..` and empty parts taken off as git does); one ending in `/` is a folder alone. None (`[]`)
   *  lists nothing. Default everything. */
  folders?: readonly string[] | undefined;
  /** Git's pathspecs, what comes after `--` in `git diff`, each as git takes it (`"*.ts"`, `":(glob)src/**"`,
   *  `":(exclude)*.lock"`), from the work tree's top. Excluded ones alone leave all the rest; none (`[]`) is
   *  everything. A rename is told only where both its names are asked for. Not beside `folders`. Default everything.
   *  See {@link GitRepository.diff} for what has no answer, and {@link GitRepository.changes} for a sparse index. */
  pathspecs?: readonly string[] | undefined;
}

/** Options for {@link GitRepository.diffRecords}: those of {@link GitRepository.diff}, with no format and no
 *  `binary`. */
export interface GitDiffRecordsOptions extends Omit<GitDiffOptions, "format" | "binary"> {
  /** Give the patch's text too, that of `diff({ format: "patch" })`, which the records then point into. It is the
   *  most of the memory a large change takes. Default `false`. */
  text?: boolean | undefined;
  /** Tell which lines were moved, in each hunk's `moved`. Default `false`. */
  moved?: boolean | undefined;
  /** With `untracked`, those files as `git status -uall` lists them, not as `git add --intent-to-add` would have them:
   *  each is a change of its own, no renamed file's new side, and beside the deletion or the rename of a tracked file
   *  whose name it has; one the user may not read is told ({@link GitDiffFile.unread}), where the answer is else
   *  `null`; and a repository is no file but a name in {@link GitDiffRecords.nested}, one with no commit too. The text
   *  has no part for either. Default `false`. */
  untrackedApart?: boolean | undefined;
}

/** Lines of both sides, numbered from 1. A side with a count of 0 has none: its start is the line before them, 0 at the
 *  file's start. */
export interface GitLineRange {
  /** The first of them on the old side. */
  readonly oldStart: number;
  /** How many there are on the old side. */
  readonly oldCount: number;
  /** The first of them on the new side. */
  readonly newStart: number;
  /** How many there are on the new side. */
  readonly newCount: number;
}

/** Lines of one side, side by side. */
export interface GitLineSpan {
  /** The first of them, from 1. */
  readonly start: number;
  /** How many there are, 1 at least. */
  readonly count: number;
}

/** The lines of a hunk that git marks as moved: those of a block of lines, with 20 ASCII letters and digits or more,
 *  that the diff's other side has too, all indented by as much more or less; a blank line in it is alike any other.
 *  Each side is told by its own match: of a block removed once and added twice, all three are. */
export interface GitMovedLines {
  /** Those removed, in order. */
  readonly old: readonly GitLineSpan[];
  /** Those added, in order. */
  readonly new: readonly GitLineSpan[];
}

/** A hunk of a {@link GitDiffFile}: the lines its `@@` line has, the unchanged ones around a change among them. */
export interface GitDiffHunk extends GitLineRange {
  /** What git writes after the second `@@`, `""` for nothing; `null`: only git can tell, see
   *  {@link GitRepository.diff}. */
  readonly heading: string | null;
  /** The lines changed alone, in order: removed on the old side, added on the new one. */
  readonly runs: readonly GitLineRange[];
  /** Those of them that were moved; `null`: not asked for. */
  readonly moved: GitMovedLines | null;
  /** Where it is in {@link GitDiffRecords.text}, from its `@@` line on; 0 and 0 with no text. */
  readonly textStart: number;
  /** The offset after its last byte there. */
  readonly textEnd: number;
}

/** A changed file. */
export interface GitDiffFile {
  /** Added, deleted, modified, renamed, of another kind (`T`: a file made a link), or unmerged, against the index or
   *  from it; from it, our side of the file may follow as a change of its own. `C`, a copy, is git's: no option here
   *  has it looked for. */
  readonly status: "A" | "C" | "D" | "M" | "R" | "T" | "U";
  /** Its name, a deleted file's last one: from the work tree's top, `/`-separated, never quoted, U+FFFD for a byte that
   *  is no UTF-8. */
  readonly path: string;
  /** What a renamed or copied file was named; `null` for any other. */
  readonly oldPath: string | null;
  /** Git's mode, `0o100644`; 0: no file on that side, or an unmerged one's new side against the index, which from
   *  the index has the mode of what is on disk; `0o160000`: a submodule. */
  readonly oldMode: number;
  /** As `oldMode`, on the new side. */
  readonly newMode: number;
  /** Git shows no lines of a side, taking it for binary. With a `T`, the other side may have a hunk. */
  readonly binary: boolean;
  /** The index does not hold the new side, which `untracked` asked for: git status' `?`, not its `A`. A renamed
   *  file's too, unless {@link GitDiffRecordsOptions.untrackedApart}. */
  readonly untracked: boolean;
  /** The user may not read this untracked file: `hunks` is empty for that, not for an empty file, and in a folder the
   *  user may not enter `newMode` is a plain file's, `0o100644`, whatever it is. With
   *  {@link GitDiffRecordsOptions.untrackedApart} alone, and never on Windows, where the answer is `null`. */
  readonly unread: boolean;
  /** None where no line changed (the mode or the name alone, an empty file), for a binary file or an unmerged one.
   *  With a `T`, the old file's, deleted, then the new one's, added. */
  readonly hunks: readonly GitDiffHunk[];
  /** Where it is in {@link GitDiffRecords.text}, from its `diff --git` line on, a `T`'s two parts together, or its
   *  `* Unmerged path` line; 0 and 0 with no text. */
  readonly textStart: number;
  /** The offset after its last byte there. */
  readonly textEnd: number;
}

/** What {@link GitRepository.diffRecords} gives. */
export interface GitDiffRecords {
  /** In the patch's order. */
  readonly files: readonly GitDiffFile[];
  /** The untracked repositories, whose files are not this one's: names as {@link GitRepository.untracked} gives them,
   *  each ending in `/`, whatever `filter` lists. Empty without {@link GitDiffRecordsOptions.untrackedApart}: each is
   *  then an added submodule in `files`. */
  readonly nested: readonly string[];
  /** The patch; `null`: not asked for, or a hunk's heading is `null`. */
  readonly text: Buffer | null;
}

/** Options for {@link GitRepository.shortId} and {@link GitRepository.shortIds}. */
export interface GitShortIdOptions {
  /** The least digits to give, as `--short=<length>`: 4 at least. Default `core.abbrev`'s. */
  length?: number | undefined;
}

/** An object of a repository, as {@link GitRepository.read} gives it. */
export interface GitObject {
  /** Its whole id, 40 or 64 hex digits. */
  readonly id: string;
  /** What kind of object it is. */
  readonly type: "commit" | "tree" | "blob" | "tag";
  /** As git stores it. Objects read in one call share their memory. */
  readonly data: Buffer;
}

/** An object for {@link GitRepository.writeObjects}; one {@link GitRepository.read} gave is one. */
export interface GitNewObject {
  readonly type: "commit" | "tree" | "blob" | "tag";
  /** As git stores it, its header left out: of a tree, for each entry its mode, a space, its name, a NUL and the bytes
   *  of its id. At most 1 GiB. */
  readonly data: Uint8Array;
}

/** For {@link GitRepository.writeObjects}. */
export interface GitWriteObjectsOptions {
  /** `true`: the repository is one the caller has just made, such as a test's fixture, so written the quickest way:
   *  three new objects or more as a pack, no wait for the disk, `core.sharedRepository` not followed. */
  readonly fresh?: boolean | undefined;
}

/** For {@link GitRepository.mergeTree}. */
export interface GitMergeTreeOptions {
  /** The commit or tree the merge starts from, as `--merge-base`, in place of the two sides' merge base. */
  readonly base?: string | undefined;
  /** As `-X theirs`: where texts conflict, the lines of `theirs`, with no marker and no conflict told. A file deleted
   *  on one side and changed on the other is still one. */
  readonly favor?: "theirs" | undefined;
  /** Writes the tree, the folders in it the merge made and the merged texts, those with markers too, as
   *  {@link GitRepository.writeObjects} does by default, so that the tree can be read or committed. Nothing is written
   *  where the answer is `null`. Default `false`. */
  readonly write?: boolean | undefined;
}

/** The answer of {@link GitRepository.mergeTree}. */
export interface GitMergedTree {
  /** The tree's id. */
  readonly tree: string;
  /** Each path in conflict once, from the tree's top, in git's order; none: the merge is clean. The tree has such a
   *  text with its markers, and a file deleted on one side as the other changed it. */
  readonly conflicts: string[];
}

/** An entry for {@link GitRepository.writeIndex}. */
export interface GitNewIndexEntry {
  /** From the work tree's top, `/`-separated. */
  readonly path: string;
  /** Git's mode: `0o100644`, `0o100755` (executable), `0o120000` (a symlink) or `0o160000` (a submodule). */
  readonly mode: number;
  /** The whole id of its blob, of a submodule its commit's. */
  readonly id: string;
}

/** Options for {@link GitRepository.tree}. */
export interface GitTreeOptions {
  /** The files and submodules of every folder below, in place of the folders. Default `false`. */
  recursive?: boolean | undefined;
  /** With `recursive`, the folders too, as `git ls-tree -r -t`: each one's own entry (mode `040000`, type `tree`) just
   *  before what is in it, the tree asked itself left out. With `folders`, `recursive` or not, also each folder entered
   *  on the way to a name, one with nothing of that name too. Default `false`. */
  trees?: boolean | undefined;
  /** Only what has one of these names from the top or absolute ones in the work tree (`.`, `..` and empty parts taken
   *  off as git does): a folder's own entry (or, `recursive`, what is in it), with a `/` at its end the entries in
   *  it. Beside the top (`.`), not `recursive`, a folder on the way to another is listed by what is in it, as git
   *  enters it. None (`[]`) lists nothing. Default everything. */
  folders?: readonly string[] | undefined;
}

/** What {@link GitRepository.aheadBehind} counts. */
export interface GitAheadBehind {
  /** The commits `left` leads to and `right` does not. */
  readonly ahead: number;
  /** Those `right` leads to and `left` does not. */
  readonly behind: number;
}

/** Options for {@link GitRepository.log}. */
export interface GitLogOptions {
  /** Where to start. Default `HEAD`. */
  from?: string | readonly string[] | undefined;
  /** Leave out the commits these lead to, through every parent. */
  not?: string | readonly string[] | undefined;
  /** Follow the first parent of a merge alone. Default `false`. */
  firstParent?: boolean | undefined;
  /** Only commits with at most this many parents, as `--max-parents`: `0`, those with none (the first commits of the
   *  history, and in a shallow clone the ones it was cut at); `1`, no merges, as `--no-merges`. Each parent counts,
   *  with `firstParent` too. Below 0, any. Default any. */
  maxParents?: number | undefined;
  /** Only commits committed at this time or earlier, in milliseconds since 1970 (as `Date.now()`), as `--before`. git
   *  dates a commit to the second, and one of the second this time is in is given; the author's date is not looked at.
   *  Older commits are found behind newer ones too. A time before 1970 is taken as 1970 itself. Default any. */
  before?: number | undefined;
  /** Only commits committed at this time or later, in milliseconds since 1970, to the second as `before`, and no way
   *  through an older one, as `--since`: a newer commit only older ones lead to is not given, and with `not` or
   *  `ancestryPath` none an older one leads to is, whatever else does. The history before that is not read, but with
   *  `not` as for {@link GitRepository.aheadBehind}. Default any. */
  since?: number | undefined;
  /** Of the commits `not` leaves, only those that descend from a commit of `not`, as `--ancestry-path`: through any
   *  parent, with `firstParent` too, by commits `before` and `since` leave. So a `since` later than the first commits
   *  after `not` leaves nothing, as in git. No answer without a commit in `not`. Default `false`. */
  ancestryPath?: boolean | undefined;
  /** After the commits given, those that bound them too, as `--boundary`: each parent of one given that is not given
   *  itself, whichever option left it out, `limit` too. {@link GitRepository.log} puts a `-` before the id of each, as
   *  `git rev-list` does; {@link GitLogRecord} says it. They are in git's order, but several with `firstParent` may
   *  not be. Default `false`. */
  boundary?: boolean | undefined;
  /** The most commits to give; below 0, all. They are given too where git fails as a parent of the last one is missing,
   *  but with `boundary`, which reads the parents and so throws. Default all. */
  limit?: number | undefined;
  /** Only commits whose message holds this text, each letter as written. A line end parts texts of which one is enough,
   *  as for git. */
  message?: string | undefined;
}

/** A field of {@link GitLogRecord} to ask {@link GitRepository.logRecords} for. */
export type GitLogField = "parents" | "tree" | "commitTime" | "files";

/** Options for {@link GitRepository.logRecords}: those of {@link GitRepository.log}, what to tell of each commit, and
 *  how a rename is told. */
export interface GitLogRecordsOptions<F extends GitLogField = "files"> extends GitLogOptions {
  /** What each record has beside `id` and `boundary`; `[]`: nothing. `"files"` costs a diff for each commit; the others
   *  read no object of a commit that git's commit-graph gives. Default `["files"]`. */
  fields?: readonly F[] | undefined;
  /** With the field `"files"`, as in {@link GitDiffOptions}: a deleted and an added file at least half alike are one
   *  change, `R`. Default `false`. */
  renames?: boolean | undefined;
}

/** A file a commit changed. */
export interface GitLogFile {
  /** Added, deleted, modified, renamed, or of another kind (`T`: a file made a link). */
  readonly status: "A" | "D" | "M" | "R" | "T";
  /** Its name, a deleted file's last one: from the top, `/`-separated, never quoted, U+FFFD for a byte that is no
   *  UTF-8. */
  readonly path: string;
  /** What a renamed file was named; `null` for any other. */
  readonly oldPath: string | null;
}

/** A commit {@link GitRepository.logRecords} gives, with every field it may be asked for. An answer has those asked
 *  alone, so its type is {@link GitLogRecordOf}: `GitLogRecordOf<"files">[]` where `fields` is left out. */
export interface GitLogRecord {
  /** Its whole id, 40 or 64 hex digits. */
  readonly id: string;
  /** Whether it is one that `boundary` added. */
  readonly boundary: boolean;
  /** The ids of its parents as git sees them: those a graft or a replacement gives it, none where a shallow clone was
   *  cut. */
  readonly parents: readonly string[];
  /** The id of its tree; of a replaced commit, its replacement's. */
  readonly tree: string;
  /** When it was committed, in milliseconds since 1970, by which git orders commits; 0 where its text names no time.
   *  One before 1970, or 2^34 seconds or more after it, which a commit-graph has no room for, may come out as
   *  another. */
  readonly commitTime: number;
  /** What it changed; empty for a merge, but with `firstParent`, and for a commit of no change. */
  readonly files: readonly GitLogFile[];
}

/** A commit with the fields `F`, those asked. */
export type GitLogRecordOf<F extends GitLogField> = Pick<GitLogRecord, "id" | "boundary" | F>;
