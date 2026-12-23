import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import type {
  GitConfigEntry,
  GitConfigOptions,
  GitDiffFormat,
  GitDiffOptions,
  GitFileStatus,
  GitRef,
  GitTrackedOptions,
  GitUntrackedMode,
  GitUntrackedOptions,
  GitWorktree,
} from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { expect } from "vite-plus/test";

import type { Files } from "./_git-import";
import { commitFirst, dataOf, filesOf, imported, importFirst } from "./_git-import";
import { gitIs } from "./_git-version";
import type { Answers } from "./_kept";
import { isKept, keeper, madeIn } from "./_kept";
import type { Env, GitEnd, GitRun } from "./_run-git";
import { askGit, askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

/** Where a question is asked: the folder git is started in, default the repository's, and its environment. */
interface Asked {
  readonly root?: string;
  readonly env?: Env;
  /** In place of the folders. */
  readonly pathspecs?: readonly string[];
  /** Of a patch: the lines git marks as moved, in reverse. */
  readonly moved?: boolean;
}

type Formats = readonly (readonly [name: string, init: readonly string[]])[];

/** git init's options for git 2's formats and for git 3's, the second where the installed git knows it (2.45). The
 *  first is the main one: with git 3 out, turn the two. */
export const BOTH_FORMATS: Formats = gitIs(45)
  ? [
      ["git 2's formats", ["--object-format=sha1", "--ref-format=files"]],
      ["git 3's formats", ["--object-format=sha256", "--ref-format=reftable"]],
    ]
  : [["git 2's formats", []]];

/** The main format alone, for a row whose answer does not hang on how git keeps its objects, its refs or its index:
 *  one of each method runs in {@link BOTH_FORMATS}. */
export const FORMATS: Formats = BOTH_FORMATS.slice(0, 1);

/** {@link GitDiffOptions.to} for the index. */
export const INDEX = { index: true } as const;

/** The states a letter of `git diff --name-status` stands for. */
const DIFF_STATES: Readonly<Record<string, GitFileStatus>> = {
  M: "modified",
  T: "modified",
  A: "added",
  D: "deleted",
  U: "unmerged",
};

/** Of a path: whether git's rules ignore it, its attribute `k`, its state. */
type Placed = readonly [ignored: boolean | null, k: string | null, state: GitFileStatus];

const CHANGE_STATES: Readonly<Record<string, GitFileStatus>> = {
  " M": "modified",
  " D": "deleted",
  "??": "untracked",
  "!!": "ignored",
};

/** A revision that rev-parse may print as more ids than one, or as none, where it is not asked to verify it. */
const ALONE = /^[-^]|\.\.|\^[@!-]|^$/;

const UNTRACKED_FORMS: readonly GitUntrackedOptions[] = [
  {},
  { directory: true },
  { ignored: true },
  { ignored: true, directory: true },
  { excludeStandard: false },
  { excludeStandard: false, directory: true },
];

const UNTRACKED_MODES: readonly GitUntrackedMode[] = ["all", "normal", "no"];

const literals = (folders: readonly string[] | undefined): string[] =>
  folders === undefined ? [] : ["--", ...folders.map((name) => `:(top,literal)${name}`)];

/** git's arguments for the folders or the pathspecs asked. */
const askedArgs = (folders: readonly string[] | undefined, pathspecs: readonly string[] | undefined): string[] =>
  pathspecs === undefined ? literals(folders) : ["--", ...pathspecs];

export const namesOf = (listed: Buffer): string[] => listed.toString().split("\0").slice(0, -1);

/** The entries of git status before those of files not tracked, a rename's being two. */
function trackedChanges(entries: readonly string[]): string[] {
  let end = 0;
  while (end < entries.length && !entries[end]!.startsWith("?? ")) {
    end += /[RC]/.test(entries[end]!.slice(0, 2)) ? 2 : 1;
  }
  return entries.slice(0, end);
}

const zeroEnded = (names: readonly string[]): string => names.map((name) => `${name}\0`).join("");

/** A path git lists nowhere: "absent" where nothing is there (it or a folder on its way missing, or a file on its way)
 *  or a folder with nothing in it that git lists, else "unknown". A folder's
 *  `/` or `/.` at its end is cut, as GitRepository takes it. */
export function onDisk(path: string): GitFileStatus {
  try {
    return lstatSync(path.replace(/(\/\.?)+$/, "")).isDirectory() ? "absent" : "unknown";
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

/**
 * The repositories of one test file, and the questions asked both of git and of GitRepository there, git's answer being
 * the one expected. git is started with no config but the repository's own and that of an empty home.
 */
export class GitCases {
  public readonly env: Env;
  /** The last git {@link ask} gave null for: its arguments, its exit code and what it said. */
  public failure = "";
  /** The fixtures of the rows, which only read them: see _kept.ts. What git says in one is asked once. */
  public readonly kept: ReturnType<typeof keeper>["kept"];
  public readonly next: ReturnType<typeof keeper>["next"];
  public readonly nextOf: ReturnType<typeof keeper>["nextOf"];
  public readonly shared: ReturnType<typeof keeper>["shared"];
  public readonly copied: ReturnType<typeof keeper>["copied"];
  public readonly keepAnswers: ReturnType<typeof keeper>["keepAnswers"];
  readonly #answers: ReturnType<typeof keeper>["answers"];
  readonly #dir: string;
  readonly #run: GitRun;
  #made = 0;
  /** Index copies no git reads now, each with its lock: written again rather than made anew. */
  readonly #copies: string[] = [];

  /** `name`: the test file's. With `loose`, what repo() and `git add` store is a file each: for a test file that reads
   *  or changes those. blobs(), trees() and stage() import a pack all the same. With `logs`, git writes reflogs. With
   *  `anew`, git is asked at each run in a kept fixture too: for a test file that tells which programs git starts. */
  public constructor(
    name: string,
    { loose = false, logs = false, anew = false }: Pick<GitRun, "loose" | "logs"> & { readonly anew?: boolean } = {},
  ) {
    const dir = tmpRoot(name).replaceAll("\\", "/");
    this.#dir = dir;
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      HOME: `${dir}/home`,
      XDG_CONFIG_HOME: `${dir}/home/xdg`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: "1700000000 +0000",
      GIT_COMMITTER_DATE: "1700000000 +0000",
    };
    this.#run = { env: this.env, loose, logs };
    const fixtures = keeper(join(import.meta.dirname, `${name}.test.ts`));
    this.kept = fixtures.kept;
    this.next = fixtures.next;
    this.nextOf = fixtures.nextOf;
    this.shared = fixtures.shared;
    this.copied = fixtures.copied;
    this.keepAnswers = fixtures.keepAnswers;
    this.#answers = anew ? () => undefined : fixtures.answers;
    this.clean();
    mkdirSync(`${dir}/home`, { recursive: true });
  }

  /** The file's folder, `/`-separated, or that of the fixture being built; its home is `home` in the first. */
  public get dir(): string {
    return madeIn(this.#dir);
  }

  public clean(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }

  /** What git prints, its last line end cut; throws where it fails. */
  public git(cwd: string, ...args: string[]): string {
    return this.gitIn(cwd, undefined, ...args);
  }

  /** {@link git} reading `input`. */
  public gitIn(cwd: string, input: string | Buffer | undefined, ...args: string[]): string {
    const kept = this.#keptAt(cwd, args, this.env, input?.toString("latin1"));
    const known = kept?.answers.get(kept.key);
    const out = known?.out ?? runGit(cwd, args, { ...this.#run, env: this.#writingApart(cwd, args, this.env), input });
    if (known === undefined) {
      kept?.answers.set(kept.key, { code: 0, out, said: "" });
    }
    return out.toString().trimEnd();
  }

  /** Where git's answer is kept: with all that sets the question apart from the others there, the config of the home
   *  too. Undefined where the answer hangs on what no question holds. */
  #keptAt(
    cwd: string,
    args: readonly string[],
    env: Env,
    input = "",
    about = "",
  ): { readonly answers: Answers; readonly key: string } | undefined {
    const answers = this.#answers(cwd);
    if (
      answers === undefined ||
      // It reads the machine's own config
      (env["GIT_CONFIG_NOSYSTEM"] !== this.env["GIT_CONFIG_NOSYSTEM"] && env["GIT_CONFIG_SYSTEM"] === undefined) ||
      env["GIT_ATTR_NOSYSTEM"] !== this.env["GIT_ATTR_NOSYSTEM"]
    ) {
      return undefined;
    }
    const own = Object.entries(env).filter(([name, value]) => value !== undefined && value !== this.env[name]);
    const gone = Object.keys(this.env).filter((name) => env[name] === undefined);
    const home = `${this.#dir}/home`;
    const isEmpty = readdirSync(home).length === 0; // as nearly always, and a tenth of the cost of the look below it
    const config = (isEmpty ? [] : readdirSync(home, { recursive: true, withFileTypes: true })).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path, "latin1") : entry.isSymbolicLink() && readlinkSync(path)];
    });
    const question = [config, cwd, args, own.sort(([a], [b]) => (a < b ? -1 : 1)), gone, input, about];
    const key = answers.asKept(JSON.stringify(question)).replaceAll(home, "/home");
    // One that names another file of this run, whose text it does not hold
    return key.includes(this.#dir) ? undefined : { answers, key };
  }

  /** How git ends, asked in `cwd`, once for a fixture. */
  public askSync(cwd: string, args: readonly string[], env: Env = this.env, input?: string): GitEnd {
    const kept = this.#keptAt(cwd, args, env, input);
    const known = kept?.answers.get(kept.key);
    const end =
      known ??
      askGitSync(cwd, args, { env: this.#writingApart(cwd, args, { ...env, GIT_OPTIONAL_LOCKS: "0" }), input });
    if (known === undefined) {
      kept?.answers.set(kept.key, end);
    }
    return end;
  }

  /** {@link askSync} without waiting for it. */
  async #end(cwd: string, args: readonly string[], env: Env, input?: string): Promise<GitEnd> {
    const kept = this.#keptAt(cwd, args, env, input);
    const known = kept?.answers.get(kept.key);
    const own = { ...env, GIT_OPTIONAL_LOCKS: "0" };
    const end = known ?? (await askGit(cwd, args, { env: this.#writingApart(cwd, args, own), input }));
    if (known === undefined) {
      kept?.answers.set(kept.key, end);
    }
    return end;
  }

  /** What git prints, writing no index; null where it fails, an exit code of 1 being a plain no. One that a signal ends
   *  fails the test, so that no state is one git crashes at. */
  public async ask(cwd: string, args: readonly string[], env: Env = this.env, input?: string): Promise<Buffer | null> {
    return this.#asked(cwd, args, env, input);
  }

  /** {@link ask}, by a copy of the index of `by.dir` with its untracked files where asked, else by the index itself. */
  async #asked(
    cwd: string,
    args: readonly string[],
    env: Env,
    input?: string,
    by?: { readonly dir: string; readonly untracked: boolean | readonly string[] },
  ): Promise<Buffer | null> {
    const kept = this.#keptAt(cwd, args, env, input, by && JSON.stringify(by));
    let end = kept?.answers.get(kept.key);
    if (end === undefined) {
      const copy = by && (await this.#copied(by.dir, env, by.untracked));
      if (copy === null) {
        end = { code: 128, out: Buffer.alloc(0), said: "git add refuses a name" };
      } else {
        const own = { ...env, ...(copy === undefined ? {} : { GIT_INDEX_FILE: copy }), GIT_OPTIONAL_LOCKS: "0" };
        end = await askGit(cwd, args, { env: this.#writingApart(cwd, args, own), input });
        if (copy !== undefined && existsSync(copy)) {
          this.#copies.push(copy);
        }
      }
      kept?.answers.set(kept.key, end);
    }
    const { code, out, said } = end;
    if (code === 0 || code === 1) {
      return out;
    }
    this.failure = `git ${args.join(" ")}: exit ${code}: ${said}`;
    return null;
  }

  /** A new repository on the branch main. */
  public init(...options: string[]): string {
    const dir = `${this.dir}/r${this.#made++}`;
    this.git(this.dir, "init", "-q", "-b", "main", ...options, dir);
    return dir;
  }

  /** A new repository whose one commit holds `files`, its objects in one pack. */
  public repo(files: Files, ...options: string[]): string {
    const dir = this.init(...options);
    this.puts(dir, files);
    commitFirst(dir, files, this.#run);
    return dir;
  }

  /** {@link repo}, of the row that runs, which `change` alone changes. */
  public keptRepo(files: Files, change: (dir: string) => void = () => {}, ...options: string[]): string {
    return this.kept(() => {
      const dir = this.repo(files, ...options);
      change(dir);
      return dir;
    });
  }

  /** {@link repo} with a file for each object, for what is told of such a file. */
  public looseRepo(files: Files, ...options: string[]): string {
    const dir = this.init(...options);
    this.puts(dir, files);
    commitFirst(dir, files, { ...this.#run, loose: true });
    return dir;
  }

  public puts(dir: string, files: Files): void {
    for (const [name, text] of Object.entries(files)) {
      const file = isAbsolute(name) ? name : join(dir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }

  /** Commits everything there is, and gives the commit's id. */
  public commit(dir: string): string {
    this.git(dir, "add", "-A");
    this.git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    return this.git(dir, "rev-parse", "HEAD");
  }

  /** Stores `text` as a blob, and gives its id. */
  public blob(dir: string, text: string | Buffer): string {
    return this.gitIn(dir, text, "hash-object", "-w", "--no-filters", "--stdin");
  }

  /** Stores `texts` as blobs in one pack, no file for each, or `loose`, and gives their ids. */
  public blobs(dir: string, texts: readonly (string | Buffer)[], loose = false): string[] {
    const parts = texts.flatMap((text, i) => [`blob\nmark :${i + 1}\n`, ...dataOf(text), `get-mark :${i + 1}\n`]);
    return imported(dir, parts, this.#run, loose ? texts.length + 1 : 0);
  }

  /** Commits each of `states`, a work tree's files, in one pack and none of them on disk; the commits' ids. */
  public trees(dir: string, states: readonly Files[]): string[] {
    const parts = states.flatMap((files, i) => [
      `commit refs/heads/trees\nmark :${i + 1}\ncommitter a <a@b.c> 1700000000 +0000\ndata 0\ndeleteall\n`,
      ...filesOf(files),
      `\nget-mark :${i + 1}\n`,
    ]);
    return imported(dir, parts, this.#run);
  }

  /** Puts `rows` on disk and in the index, with no stat git could trust, and commits the index. */
  public stage(
    dir: string,
    rows: readonly (readonly [name: string, indexed: string | Buffer, onDisk: string | Buffer])[],
  ): void {
    importFirst(dir, Object.fromEntries(rows), this.#run);
    this.git(dir, "read-tree", "HEAD");
    this.puts(dir, Object.fromEntries(rows.map(([name, , onDisk]) => [name, onDisk])));
  }

  /** Expects git's status of `names`, and its hunks and patch for what changes; gives how many are of each status. */
  public async expectSame(dir: string, names: readonly string[], env: Env = this.env) {
    const index = readFileSync(`${dir}/.git/index`);
    const ours = this.repository(dir, env).statusSync(names.map((name) => `${dir}/${name}`));
    const says = await this.states(dir, names, false, env);
    if (says === null) {
      throw new Error(this.failure);
    }
    if (!isKept(dir)) {
      writeFileSync(`${dir}/.git/index`, index); // git diff writes the stats it found, and nothing is compared after
    }
    const wrong = names.flatMap((name, i) => (ours[i] === says[i] ? [] : [[name, says[i], ours[i]]]));
    expect(wrong, "[name, git's, ours]").toEqual([]);
    await this.expectDiff(dir, { format: "hunks" }, { env });
    await this.expectDiff(dir, { format: "patch" }, { env });
    const count = (state: string) => says.filter((each) => each === state).length;
    return { clean: count("clean"), modified: count("modified") };
  }

  /** {@link expectSame} of `files`, each written once, with each of its texts as the index's in turn, and with no stat
   *  git could trust, and once {@link expectBlobIds}; gives the sums. */
  public async expectIndexed(
    dir: string,
    files: readonly (readonly [name: string, onDisk: string | Buffer, indexed: readonly (string | Buffer)[]])[],
    env: Env = this.env,
  ): Promise<{ clean: number; modified: number }> {
    this.puts(dir, Object.fromEntries(files));
    const texts = [...new Set(files.flatMap((file) => file[2]))];
    const ids = this.blobs(dir, texts);
    const idOf = new Map(texts.map((text, i) => [text, ids[i]]));
    const sums = { clean: 0, modified: 0 };
    for (let turn = 0; ; ++turn) {
      const held = files.filter((file) => file[2].length > turn);
      if (held.length === 0) {
        return sums;
      }
      const info = held.map(([name, , indexed]) => `100644 ${idOf.get(indexed[turn]!)}\t${name}\0`);
      rmSync(`${dir}/.git/index`, { force: true });
      this.gitIn(dir, info.join(""), "update-index", "-z", "--index-info");
      const { clean, modified } = await this.expectSame(
        dir,
        held.map(([name]) => name),
        env,
      );
      if (turn === 0) {
        await this.expectBlobIds(
          dir,
          held.map(([name]) => name),
          env,
        );
      }
      sums.clean += clean;
      sums.modified += modified;
    }
  }

  /** Expects of `names` the ids `git hash-object` gives, null for one it fails at; gives them. */
  public async expectBlobIds(dir: string, names: readonly string[], env: Env = this.env): Promise<(string | null)[]> {
    const lines = names.map((name) => `${name}\n`).join("");
    const together = await this.ask(dir, ["hash-object", "--stdin-paths"], env, lines);
    const alone = async (name: string) =>
      (await this.ask(dir, ["hash-object", "--", name], env))?.toString().trimEnd() ?? null;
    const says = together?.toString().split("\n").slice(0, -1) ?? (await Promise.all(names.map(alone)));
    const paths = names.map((name) => `${dir}/${name}`);
    const ours = await this.repository(dir, env).blobIds(paths);
    const wrong = names.flatMap((name, i) => (ours[i] === says[i] ? [] : [[name, says[i], ours[i]]]));
    expect(wrong, "[name, git's, ours]").toEqual([]);
    expect(ours).toHaveLength(names.length);
    expect(this.repository(dir, env).blobIdsSync(paths)).toEqual(ours);
    return ours;
  }

  /** One to compare with git, which has no way to start no filter's program. */
  public repository(root: string, env: Env = this.env): GitRepository {
    return new GitRepository({ root, env, filters: true });
  }

  /** The state of each of `names` by what git diff and git ls-files list; null where git fails. git diff may write the
   *  stats it read to the index, so GitRepository is asked first. */
  public async states(
    dir: string,
    names: readonly string[],
    ignored = false,
    env: Env = this.env,
  ): Promise<GitFileStatus[] | null> {
    const diff = ["diff", "--no-ext-diff", "--no-renames", "--ignore-submodules=none", "--name-status", "-z"];
    const others = ["ls-files", "-z", "--others"];
    // git diff writes the stats it read to the index, a copy where that may not change
    const isCopied = isKept(dir) && env["GIT_INDEX_FILE"] === undefined && existsSync(`${dir}/.git/index`);
    const [changes, listed, left] = await Promise.all([
      this.#asked(dir, diff, env, undefined, isCopied ? { dir, untracked: false } : undefined),
      this.ask(dir, ["ls-files", "-z", "-t", "--cached", "--others"], env), // "? " before the name of an untracked one
      ignored ? this.ask(dir, [...others, "--ignored", "--exclude-standard"], env) : Buffer.alloc(0),
    ]);
    if (changes === null || listed === null || left === null) {
      return null;
    }
    const changed = new Map<string, GitFileStatus>();
    const fields = namesOf(changes);
    for (let i = 0; i < fields.length; i += 2) {
      // An unmerged file that also differs from its own side is listed twice
      if (changed.get(fields[i + 1]!) !== "unmerged") {
        changed.set(fields[i + 1]!, DIFF_STATES[fields[i]!]!);
      }
    }
    const namesIn = (untracked: boolean) =>
      new Set(
        namesOf(listed)
          .filter((line) => line.startsWith("? ") === untracked)
          .map((line) => line.slice(2)),
      );
    const tracked = namesIn(false);
    const folders = new Set(Array.from(tracked).flatMap((name) => parents(name)));
    const unknown = namesIn(true);
    const out = new Set(namesOf(left));
    return names.map((name) => {
      const state = changed.get(name);
      if (state !== undefined) {
        return state;
      }
      if (tracked.has(name)) {
        return "clean";
      }
      if (unknown.has(name)) {
        return out.has(name) ? "ignored" : "untracked";
      }
      const folder = name.replace(/(?:^|\/)\.?$/, "");
      if (folders.has(folder)) {
        return "tracked";
      }
      // A folder is as the files below it are; a repository's is listed itself, its `/` at the end
      const below = Array.from(unknown).filter((each) => folder === "" || each.startsWith(`${folder}/`));
      if (below.length > 0) {
        return below.every((each) => out.has(each)) ? "ignored" : "untracked";
      }
      return onDisk(`${dir}/${name}`);
    });
  }

  /**
   * Expects the state `expected` gives each name, git's and GitRepository's, one git lists nowhere being `"absent"`
   * or `"unknown"` as {@link onDisk} tells.
   * Those of `left`, git's answers too, are the ones GitRepository documents it leaves to git.
   */
  public async expectStates(
    dir: string,
    expected: Readonly<Record<string, GitFileStatus>>,
    options: { readonly ignored?: boolean; readonly left?: Readonly<Record<string, GitFileStatus>> } & Asked = {},
  ): Promise<void> {
    const { ignored = false, left = {}, env = this.env, root = dir } = options;
    const all = { ...expected, ...left };
    const names = Object.keys(all);
    const paths = names.map((name) => `${dir}/${name}`);
    const ours = this.repository(root, env).statusSync(paths, { ignored });
    const says = await this.states(dir, names, ignored, env);
    const rows = (states: readonly GitFileStatus[] | null) => states?.map((state, i) => [names[i], state]) ?? null;
    expect(rows(says), says === null ? this.failure : "git").toEqual(rows(Object.values(all)));
    expect(rows(ours), "ours").toEqual(names.map((name) => [name, name in left ? "unknown" : expected[name]]));
  }

  /** Expects git's tracked names, with and without their entries, and gives them. */
  public async expectTracked(dir: string, options: GitTrackedOptions = {}, asked: Asked = {}): Promise<string[]> {
    const { root = dir, env = this.env } = asked;
    const said = await this.ask(dir, ["ls-files", "-z", "-s", ...askedArgs(options.folders, options.pathspecs)], env);
    const names = said && namesOf(said).map((entry) => entry.slice(entry.indexOf("\t") + 1));
    const repository = this.repository(root, env);
    const forms = [options, { ...options, stage: true }];
    expect(forms.map((form) => repository.trackedSync(form)?.toString() ?? null)).toEqual([
      names && zeroEnded(names),
      said?.toString() ?? null,
    ]);
    return names ?? [];
  }

  /** Expects the entries git compares with nothing on disk, and gives them. */
  public async expectUnchecked(dir: string): Promise<string[]> {
    const tagged = namesOf((await this.ask(dir, ["ls-files", "-z", "-v"]))!);
    const names = tagged.filter((line) => /^(?:[a-z]|S)/.test(line)).map((line) => line.slice(2));
    expect(this.repository(dir).trackedSync({ unchecked: true })?.toString()).toEqual(zeroEnded(names));
    return names;
  }

  /** Expects git's untracked names in every form of the list, and gives those of each form. */
  public async expectUntracked(dir: string, folders?: readonly string[], asked: Asked = {}): Promise<string[][]> {
    const { root = dir, env = this.env, pathspecs } = asked;
    const asks = (form: GitUntrackedOptions) => this.ask(dir, untrackedArgs(form, folders, pathspecs), env);
    const [first, ...others] = UNTRACKED_FORMS;
    const told = await Promise.all(others.map(asks));
    // The first form lists what no rule leaves out: of every name, those not among the ignored
    const [, left, , every] = told;
    const ignored = left && new Set(namesOf(left));
    const kept = ignored && every && namesOf(every).filter((name) => !ignored.has(name));
    const says = [kept ? Buffer.from(zeroEnded(kept)) : await asks(first!), ...told];
    const repository = this.repository(root, env);
    const rows = (lists: readonly (Buffer | null)[]) =>
      lists.map((list, i) => [JSON.stringify(UNTRACKED_FORMS[i]), list?.toString() ?? null]);
    const ours = UNTRACKED_FORMS.map((form) => repository.untrackedSync({ ...form, folders, pathspecs }));
    expect(rows(ours), `in ${(pathspecs ?? folders)?.join() ?? "every folder"}`).toEqual(rows(says));
    return says.map((said) => (said === null ? [] : namesOf(said)));
  }

  /** Expects what git status prints with each mode of untracked files, and gives the entries of "all": with no renames,
   *  or those it finds by itself. */
  public async expectChanges(
    dir: string,
    folders?: readonly string[],
    asked: Asked & { readonly renames?: boolean; readonly pathspecs?: readonly string[] } = {},
  ): Promise<string[]> {
    const { root = dir, env = this.env, renames = false, pathspecs } = asked;
    const literal = pathspecs === undefined ? ["--literal-pathspecs"] : [];
    const status = [...literal, "status", "--porcelain", "-z", ...(renames ? [] : ["--no-renames"])];
    const names = pathspecs ?? folders ?? [];
    const asks = async (untracked: GitUntrackedMode) => {
      const said = await this.ask(dir, [...status, `--untracked-files=${untracked}`, "--", ...names], env);
      return said && namesOf(said);
    };
    const [all, normal] = await Promise.all([asks("all"), asks("normal")]);
    // The changes of tracked files come first, the same in each mode but for a submodule: "no" looks for no file in it.
    // Their names are from the work tree's top, so only there do they tell which is one
    const isTop = existsSync(`${dir}/.git`) && env["GIT_DIR"] === undefined && env["GIT_WORK_TREE"] === undefined;
    const tracked = normal && trackedChanges(normal);
    const isTold = tracked?.every((entry) => isTop && !existsSync(`${dir}/${entry.slice(3)}/.`));
    const says = [all, normal, isTold ? tracked! : await asks("no")];
    const repository = this.repository(root, env);
    const rows = (lists: readonly (readonly string[] | null)[]) => lists.map((list, i) => [UNTRACKED_MODES[i], list]);
    const ours = UNTRACKED_MODES.map((untracked) => repository.changesSync({ untracked, folders, pathspecs, renames }));
    expect(
      rows(ours.map((list) => list && namesOf(list))),
      `changes in ${pathspecs?.join(" ") ?? folders?.join() ?? "every folder"}`,
    ).toEqual(rows(says));
    return all ?? [];
  }

  /** What git diff prints for the options, the new files they ask for put in a copy of the index; null where git add
   *  refuses one named. */
  public async diff(dir: string, options: GitDiffOptions, asked: Asked = {}): Promise<string | null> {
    const text = await this.#printed(dir, options, FLAGS[options.format ?? "raw"], asked);
    return text !== null && options.format === "hunks" ? inFormat(text, "hunks") : text;
  }

  /** {@link expectDiff} of `options` with each of `forms`: one git answers for those that differ in their format alone,
   *  and each has its own where that one fails. A patch and the hunks always do: after a count git begins them by the
   *  algorithm of the last file's driver. */
  public async expectForms(
    dir: string,
    options: GitDiffOptions,
    forms: readonly GitDiffOptions[],
    asked: Asked = {},
  ): Promise<(string | null)[]> {
    const rows = forms.map((form) => {
      const { format = "raw", ...others } = { ...options, ...form };
      const isPatch = format === "patch" || format === "hunks";
      return { format, others, key: `${JSON.stringify(others)}${isPatch ? ` ${format}` : ""}` };
    });
    const joint = new Map<string, Promise<string | null>>();
    for (const { others, key } of rows) {
      const formats = rows.filter((row) => row.key === key).map((row) => row.format);
      if (formats.length > 1 && formats[0] !== "patch" && !joint.has(key)) {
        // Every answer but the counts and the patch is told by --raw
        const flags = new Set([
          "--raw",
          ...formats.filter((format) => !format.startsWith("name-")).flatMap((format) => FLAGS[format]),
        ]);
        joint.set(key, this.#printed(dir, others, [...flags], asked));
      }
    }
    return Promise.all(
      rows.map(async ({ format, others, key }) => {
        const said = (await joint.get(key)) ?? null;
        const form = { ...others, format };
        return this.#expectText(
          dir,
          form,
          said === null ? await this.diff(dir, form, asked) : inFormat(said, format),
          asked,
        );
      }),
    );
  }

  /** Expects `text` of GitRepository, and gives it. */
  #expectText(dir: string, form: GitDiffOptions, text: string | null, { root = dir, env = this.env }: Asked) {
    const ours = this.repository(root, env).diffSync(form)?.toString("latin1") ?? null;
    expect(ours, JSON.stringify(form)).toEqual(text);
    return text;
  }

  /** What git diff prints with `flags` in place of the options' format. */
  async #printed(
    dir: string,
    options: GitDiffOptions,
    flags: readonly string[],
    { root = dir, env = this.env, moved = false }: Asked,
  ): Promise<string | null> {
    const args = moved ? movedArgs(diffArgs(options)) : diffArgs(options, flags);
    // From a copy of the index, locked: else git diff, its answer given, refreshes it, which may fail at a filter
    if (options.to !== undefined) {
      return (await this.ask(root, args, env))?.toString("latin1") ?? null;
    }
    const by = { dir, untracked: options.untracked ?? false };
    return (await this.#asked(root, args, env, undefined, by))?.toString("latin1") ?? null;
  }

  /** The git directory of `dir`, asked of git where it is neither `dir` nor a folder in it. */
  async #gitDir(dir: string): Promise<string> {
    const found = [`${dir}/.git`, dir].find((of) => existsSync(`${of}/HEAD`) && existsSync(`${of}/objects`));
    return found !== undefined
      ? found
      : (await this.ask(dir, ["rev-parse", "--absolute-git-dir"]))!.toString().trimEnd();
  }

  /** A locked copy of the index of `dir`, its `untracked` files, or those named, in it by `git add --intent-to-add`;
   *  null where git refuses one named. */
  async #copied(dir: string, env: Env, untracked: boolean | readonly string[]): Promise<string | null> {
    const index = `${await this.#gitDir(dir)}/index`;
    const indexed = existsSync(index);
    const copy = (indexed ? this.#copies.pop() : undefined) ?? `${this.dir}/index-${this.#made++}`;
    const own = { ...env, GIT_INDEX_FILE: copy, GIT_OPTIONAL_LOCKS: "0" }; // a submodule's index is not refreshed
    if (indexed) {
      const { atime, mtime } = statSync(index);
      writeFileSync(copy, readFileSync(index));
      utimesSync(copy, atime, mtime); // the files as new as the index are told by its time
    }
    const named = typeof untracked === "object";
    const names = named
      ? zeroEnded(untracked)
      : untracked
        ? (await askGit(dir, ["ls-files", "-z", "--others", "--exclude-standard"], { env: own })).out.toString()
        : "";
    if (names !== "") {
      rmSync(`${copy}.lock`, { force: true });
      const add = ["--literal-pathspecs", "-c", "advice.addEmbeddedRepo=false", "add", "--intent-to-add", "--sparse"];
      const literal = Object.fromEntries(Object.entries(own).filter(([key]) => !key.endsWith("_PATHSPECS")));
      const added = [...add, "--pathspec-from-file=-", "--pathspec-file-nul"];
      // git add writes to the store, even where it stores nothing
      const { code, said } = await askGit(dir, added, {
        env: isKept(dir) ? this.#apart(dir, literal) : literal,
        input: names,
      });
      if (code !== 0) {
        expect(named, `git add --intent-to-add: ${said}`).toBe(true);
        this.#copies.push(copy);
        return null;
      }
    }
    writeFileSync(`${copy}.lock`, "");
    return copy;
  }

  /** `env` with a store of objects to write to, that of `dir` being read beside it: new each time, so that no question
   *  finds what another stored. */
  #apart(dir: string, env: Env): Env {
    const store = this.askSync(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).out;
    const own = `${this.dir}/objects-${this.#made++}`;
    mkdirSync(own);
    return { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: store.toString().trimEnd(), GIT_OBJECT_DIRECTORY: own };
  }

  /** The environment for `args` in `cwd`: {@link #apart} where it would store trees in what may not change, as every
   *  git does that reads a sparse index whole. */
  #writingApart(cwd: string, args: readonly string[], env: Env): Env {
    const index = `${cwd}/.git/index`;
    const isWriting =
      args[0] !== "rev-parse" &&
      this.#answers(cwd) !== undefined &&
      existsSync(index) &&
      readFileSync(index).includes("sdir");
    return isWriting ? this.#apart(cwd, env) : env;
  }

  /** Expects git's list of the changes the options ask for, and gives git's. */
  public async expectDiff(dir: string, options: GitDiffOptions, asked: Asked = {}): Promise<string | null> {
    return this.#expectText(dir, options, await this.diff(dir, options, asked), asked);
  }

  /** The state of the attribute `name` git gives each path, relative to `root`. */
  public async attributes(root: string, paths: readonly string[], name: string, env: Env = this.env) {
    const said = await this.ask(root, ["check-attr", "-z", "--stdin", name], env, zeroEnded(paths));
    return said === null ? null : namesOf(said).filter((_, i) => i % 3 === 2);
  }

  /** Expects git's states of the attribute `name`, and gives them by path. */
  public async expectAttributes(
    root: string,
    paths: readonly string[],
    name = "k",
    env: Env = this.env,
  ): Promise<Record<string, string>> {
    const says = (await this.attributes(root, paths, name, env))!;
    const ours = this.repository(root, env).attributeSync(
      paths.map((path) => `${root}/${path}`),
      name,
    );
    const rows = (states: readonly (string | null)[]) => states.map((state, i) => [paths[i], state]);
    expect(rows(ours), name).toEqual(rows(says));
    return Object.fromEntries(paths.map((path, i) => [path, says[i]!]));
  }

  /**
   * Expects of each absolute path what git, asked in `root`, says of it, and gives that: whether it is ignored, its
   * attribute `k`, its state, asked of it alone; null and "unknown" where git fails.
   */
  public async expectPlaced(
    root: string,
    paths: readonly string[],
    env: Env = this.env,
  ): Promise<Record<string, Placed>> {
    const [rules, states] = await Promise.all([
      this.#ruled(root, paths, env),
      Promise.all(paths.map((path) => this.#stateAlone(root, path, env))),
    ]);
    return this.#expectSaid(root, paths, env, rules, states);
  }

  /** {@link expectPlaced} of `names` below the folder `top`, "" for itself, each spelled as git has it: one git tells
   *  the states of all. */
  public async expectBelow(
    root: string,
    top: string,
    names: readonly string[],
    env: Env = this.env,
  ): Promise<Record<string, Placed>> {
    const paths = names.map((name) => (name === "" ? top : `${top}/${name}`));
    const [rules, listed] = await Promise.all([this.#ruled(root, paths, env), this.#listed(root, paths, env)]);
    const states =
      listed === null
        ? await Promise.all(paths.map((path) => this.#stateAlone(root, path, env))) // it fails at one path for all
        : names.map((name, i) => {
            const isOf = (of: string) => name === "" || of === name || of.startsWith(`${name}/`);
            return stateOf(
              paths[i]!,
              listed.entries.filter(isOf),
              listed.changes.filter((change) => isOf(change.slice(3))),
            );
          });
    return this.#expectSaid(root, paths, env, rules, states);
  }

  /** Expects of GitRepository what git said of each path, and gives that. */
  #expectSaid(
    root: string,
    paths: readonly string[],
    env: Env,
    rules: readonly (readonly [boolean | null, string | null])[],
    told: readonly GitFileStatus[],
  ): Record<string, Placed> {
    const says = rules.map((rule, i): Placed => [...rule, told[i]!]);
    const repository = this.repository(root, env);
    const ignored = repository.isIgnoredSync(paths);
    const attributes = repository.attributeSync(paths, "k");
    const states = repository.statusSync(paths, { ignored: true });
    expect(
      paths.map((path, i) => [path, ignored[i], attributes[i], states[i]]),
      root,
    ).toEqual(paths.map((path, i) => [path, ...says[i]!]));
    return Object.fromEntries(paths.map((path, i) => [path, says[i]!]));
  }

  /** Whether git ignores each of `paths`, and the attribute `k` it gives it; null where it fails. */
  async #ruled(
    root: string,
    paths: readonly string[],
    env: Env,
  ): Promise<(readonly [ignored: boolean | null, k: string | null])[]> {
    if (paths.some((path) => /[^\0-\x7f]/.test(path))) {
      // Each by an argument, whose accents git composes, as it does none of what it reads
      return Promise.all(
        paths.map(async (path) => {
          const left = await this.ask(root, ["check-ignore", "--no-index", "--", path], env);
          const attribute = await this.ask(root, ["check-attr", "-z", "k", "--", path], env);
          return [left && left.length > 0, attribute && namesOf(attribute)[2]!];
        }),
      );
    }
    const [rules, values] = await Promise.all([
      this.#eachPath(root, ["check-ignore", "-z", "--no-index", "-v", "-n"], 4, paths, env),
      this.#eachPath(root, ["check-attr", "-z", "k"], 3, paths, env),
    ]);
    // The pattern is "" where none matches, and starts with `!` where it takes the path back
    return paths.map((_, i) => [rules[i]! && /^[^!]/.test(rules[i]![2]!), values[i]?.[2] ?? null]);
  }

  /** The `width` fields the git `args` prints of each of `paths`, null for one it ends at: the next git is asked for
   *  those after it. */
  async #eachPath(
    root: string,
    args: readonly string[],
    width: number,
    paths: readonly string[],
    env: Env,
  ): Promise<(string[] | null)[]> {
    const says: (string[] | null)[] = [];
    while (says.length < paths.length) {
      const input = zeroEnded(paths.slice(says.length));
      const { code, out } = await this.#end(root, [...args, "--stdin"], env, input);
      const fields = namesOf(out);
      for (let i = 0; i < fields.length; i += width) {
        says.push(fields.slice(i, i + width));
      }
      if (code > 1) {
        says.push(null);
      } else if (fields.length === 0) {
        throw new Error(`git ${args.join(" ")} said nothing of ${paths[says.length]}`);
      }
    }
    return says;
  }

  async #stateAlone(root: string, path: string, env: Env): Promise<GitFileStatus> {
    const listed = await this.#listed(root, [path], env);
    if (listed === null) {
      return "unknown";
    }
    const state = stateOf(path, listed.entries, listed.changes);
    return state === "absent" ? onDisk(await this.#inTop(root, path, env)) : state;
  }

  /** `path` with the top spelled as on disk, where git took it in other letters under core.ignoreCase. */
  async #inTop(root: string, path: string, env: Env): Promise<string> {
    const top = String((await this.ask(root, ["rev-parse", "--show-toplevel"], env)) ?? "").trimEnd();
    const folds = top !== "" && path.slice(0, top.length).toLowerCase() === top.toLowerCase();
    return folds && (path.length === top.length || path[top.length] === "/") ? top + path.slice(top.length) : path;
  }

  /** What git lists of its index for `paths`, and of their changes; null where it fails, as at one path outside. */
  async #listed(
    root: string,
    paths: readonly string[],
    env: Env,
  ): Promise<{ readonly entries: readonly string[]; readonly changes: readonly string[] } | null> {
    const status = ["status", "--porcelain", "-z", "-uall", "--ignored", "--no-renames"];
    const [entries, changes] = await Promise.all([
      this.ask(root, ["--literal-pathspecs", "ls-files", "--full-name", "-z", "--", ...paths], env),
      this.ask(root, ["--literal-pathspecs", ...status, "--", ...paths], env),
    ]);
    return entries && changes && { entries: namesOf(entries), changes: namesOf(changes) };
  }

  /** Expects of each path, absolute or relative to `root`, whether git check-ignore --no-index says it is, and gives
   *  those. */
  public async expectIgnored(root: string, paths: readonly string[], env: Env = this.env): Promise<string[]> {
    const said = await this.ask(root, ["check-ignore", "--no-index", "-z", "--stdin"], env, zeroEnded(paths));
    const ignored = new Set(namesOf(said!));
    const ours = this.repository(root, env).isIgnoredSync(
      paths.map((path) => (isAbsolute(path) ? path : `${root}/${path}`)),
    );
    expect(paths.map((path, i) => [path, ours[i]])).toEqual(paths.map((path) => [path, ignored.has(path)]));
    return paths.filter((path) => ignored.has(path));
  }

  /** The entries git config lists; null where git fails. */
  public async configEntries(
    root: string,
    local: GitConfigOptions["local"] = false,
    env: Env = this.env,
  ): Promise<GitConfigEntry[] | null> {
    const scope = local === "worktree" || local === false ? [] : ["--local", "--includes"];
    const said = await this.ask(root, ["config", ...scope, "--list", "-z"], env);
    return (
      said &&
      namesOf(said).map((entry): GitConfigEntry => {
        const end = entry.indexOf("\n");
        return end < 0 ? [entry, null] : [entry.slice(0, end), entry.slice(end + 1)];
      })
    );
  }

  /** Expects the object git finds by each name, and its list of the refs below each prefix; gives the last list. */
  public async expectRefs(
    root: string,
    names: readonly string[],
    prefixes: readonly string[] = ["refs/"],
    env: Env = this.env,
  ): Promise<GitRef[]> {
    const repository = this.repository(root, env);
    const ours = repository.refsSync(names);
    const [found, ...lists] = await Promise.all([
      this.ask(root, ["cat-file", "--batch-check=%(objectname)", "-z"], env, zeroEnded(names)),
      ...prefixes.map((prefix) => this.refList(root, prefix, env)),
    ]);
    const oids = found?.toString().split("\n");
    expect(ours?.map((ref, i) => [names[i], ref?.oid ?? null])).toEqual(
      oids && names.map((name, i) => [name, oids[i]!.includes(" ") ? null : oids[i]]),
    );
    expect(prefixes.map((prefix) => [prefix, repository.refListSync({ prefix })])).toEqual(
      prefixes.map((prefix, i) => [prefix, lists[i]]),
    );
    return lists.at(-1) ?? [];
  }

  /** The id git rev-parse gives each of `revisions`, null where it fails: one git answers for all up to the first it
   *  fails at, two at once for the halves of those after it, and a revision {@link ALONE} is asked by itself. */
  async #resolved(root: string, revisions: readonly string[], env: Env): Promise<(string | null)[]> {
    const ids = new Map<string, string | null>();
    const alone = async (revision: string) => {
      const said = await this.ask(root, ["rev-parse", "--verify", "-q", "--end-of-options", revision], env);
      ids.set(revision, said?.toString().match(/^[0-9a-f]{40,64}$/m)?.[0] ?? null);
    };
    const together = async (asked: readonly string[]): Promise<void> => {
      if (asked.length === 0) {
        return;
      }
      const { code, out } = await this.#end(root, ["rev-parse", "-q", ...asked, "--"], env);
      const lines = out.toString().split("\n").slice(0, -1);
      const told = code === 0 ? asked.length : lines.length;
      for (const [i, revision] of asked.slice(0, told).entries()) {
        ids.set(revision, lines[i]!);
      }
      if (code !== 0) {
        ids.set(asked[told]!, null);
        const half = (told + 1 + asked.length) >> 1;
        await Promise.all([together(asked.slice(told + 1, half)), together(asked.slice(half))]);
      }
    };
    const joint = new Set(revisions.filter((revision) => !ALONE.test(revision)));
    await Promise.all([together([...joint]), ...revisions.filter((revision) => ALONE.test(revision)).map(alone)]);
    return revisions.map((revision) => ids.get(revision)!);
  }

  /** The id git gives each of `revisions` in `root`, null where it fails: as GitRepository does. */
  public async expectRevisions(
    root: string,
    revisions: readonly string[],
    env: Env = this.env,
    opens = true, // whether git takes the config
  ): Promise<(string | null)[]> {
    const ids = await this.#resolved(root, revisions, env);
    const answer = this.repository(root, env).resolveSync(revisions);
    expect(answer !== null, root).toBe(opens);
    const ours = answer ?? revisions.map(() => null);
    const shown = (of: readonly (string | null | undefined)[]) => revisions.map((name, i) => `${name} = ${of[i]}`);
    expect(shown(ours), root).toEqual(shown(ids));
    return ids;
  }

  /** The refs git for-each-ref lists at and below `prefix`; null where it fails. */
  public async refList(root: string, prefix: string, env: Env = this.env): Promise<GitRef[] | null> {
    const format = "--format=%(objectname) %(refname) %(symref)";
    const said = await this.ask(root, ["for-each-ref", format, ...(prefix ? [prefix] : [])], env);
    return (
      said &&
      said
        .toString()
        .split("\n")
        .slice(0, -1)
        .map((line) => {
          const [oid, name, target] = line.split(" ");
          return { name: name!, oid: oid!, target: target || null };
        })
    );
  }

  /** Expects git's list of the work trees, asked in `root`, and gives it. */
  public async expectWorktrees(root: string, env: Env = this.env): Promise<GitWorktree[]> {
    const said = await this.ask(root, ["worktree", "list", "--porcelain", "-z"], env);
    const trees = said && said.toString().split("\0\0").slice(0, -1).map(worktreeOf);
    expect(this.repository(root, env).worktreesSync(), root).toEqual(trees);
    return trees ?? [];
  }
}

/** The state of `path` by the entries git lists for it and their changes: its own, "tracked" for a folder's, that of
 *  the files in a folder with none, or {@link onDisk}'s. */
function stateOf(path: string, entries: readonly string[], changes: readonly string[]): GitFileStatus {
  const lastOf = (name: string) =>
    name
      .slice(name.lastIndexOf("/") + 1)
      .normalize()
      .toLowerCase();
  const last = lastOf(path);
  const isOwn = (name: string) => lastOf(name) === last;
  if (entries.length > 0 && !entries.some(isOwn)) {
    return "tracked";
  }
  const change = changes.find((line) => isOwn(line.slice(3)));
  if (change !== undefined) {
    return CHANGE_STATES[change.slice(0, 2)]!;
  }
  if (entries.length === 0 && changes.length > 0 && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    return changes.every((line) => line.startsWith("!!")) ? "ignored" : "untracked";
  }
  return entries.length > 0 ? "clean" : onDisk(path);
}

function parents(name: string): string[] {
  const parts = name.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

function untrackedArgs(
  form: GitUntrackedOptions,
  folders: readonly string[] | undefined,
  pathspecs: readonly string[] | undefined,
): string[] {
  const args = ["ls-files", "-z", "--others"];
  if (form.excludeStandard !== false) {
    args.push("--exclude-standard");
  }
  if (form.ignored) {
    args.push("--ignored");
  }
  if (form.directory) {
    args.push("--directory");
  }
  return args.concat(askedArgs(folders, pathspecs));
}

/** A patch of hunk headers as the hunks format has them. */
const PATCH = ["-p", "-U0", "--inter-hunk-context=0", "--no-color"];

const FLAGS: Readonly<Record<GitDiffFormat, readonly string[]>> = {
  raw: ["--raw"],
  "name-status": ["--name-status"],
  "name-only": ["--name-only"],
  numstat: ["--numstat"],
  "raw-numstat": ["--raw", "--numstat"],
  hunks: ["--raw", ...PATCH],
  patch: [], // of a command of its own
};

/** The command whose text the patch format has, up to its sides: 1e9 lines are git's whole file on every platform. */
const patchArgs = ({ context = 3, renames, srcPrefix = "a/", dstPrefix = "b/" }: GitDiffOptions): string[] => [
  ...(
    `-c core.quotePath=false -c diff.suppressBlankEmpty=false diff -p --full-index -U${Math.min(context, 1e9)} ` +
    "--inter-hunk-context=0 --submodule=short --no-color --no-ext-diff --no-textconv " +
    `--ignore-submodules=untracked ${renames ? "-M -l0" : "--no-renames"}`
  ).split(" "),
  `--src-prefix=${srcPrefix}`,
  `--dst-prefix=${dstPrefix}`,
];

export function diffArgs(options: GitDiffOptions, flags = FLAGS[options.format ?? "raw"]): string[] {
  const { from = "HEAD", mergeBase, to, filter, renames, folders, pathspecs, format } = options;
  const args = format === "patch" ? patchArgs(options) : ["diff", ...flags, "--no-abbrev", "-z"];
  if (format !== "patch") {
    args.push("--no-ext-diff", "--no-textconv", "--ignore-submodules=untracked");
    args.push(...(renames ? ["-M", "-l0"] : ["--no-renames"]));
  }
  args.push(...(mergeBase ? ["--merge-base"] : []));
  if (typeof from === "object") {
    args.push("--ours"); // else a patch of an unmerged file is a combined one
  }
  if (filter !== undefined) {
    args.push(`--diff-filter=${filter}`);
  }
  if (typeof to === "object") {
    args.push("--cached");
  }
  return args.concat(
    typeof from === "string" ? from : [],
    typeof to === "string" ? to : [],
    "--",
    pathspecs ?? literals(folders).slice(1),
  );
}

/** `args` of a patch, with the lines moved in reverse. */
const movedArgs = (args: readonly string[]): string[] => [
  "-c",
  "color.diff.oldMoved=reverse",
  "-c",
  "color.diff.newMoved=reverse",
  ...args.flatMap((arg) =>
    arg === "--no-color"
      ? ["--color", "--color-moved=blocks", "--color-moved-ws=allow-indentation-change", "--ws-error-highlight=none"]
      : arg,
  ),
];

/** What git diff prints in `format`, from what it prints of --raw, of --numstat where a count is asked for, and of a
 *  patch at once: each list in that order, and a NUL before the patch. */
function inFormat(text: string, format: GitDiffFormat): string {
  const fieldEnd = (from: number, count: number): number => {
    let end = from;
    for (let i = 0; i < count; ++i) {
      end = text.indexOf("\0", end) + 1;
    }
    return end;
  };
  let records = "";
  let names = "";
  let at = 0;
  while (text[at] === ":") {
    const name = fieldEnd(at, 1);
    const status = text.slice(text.lastIndexOf(" ", name) + 1, name);
    const last = /^[RC]/.test(status) ? fieldEnd(name, 1) : name;
    at = fieldEnd(last, 1);
    records += status + text.slice(name, at);
    names += text.slice(last, at);
  }
  const counts = at;
  for (let line = text.slice(at, at + 40); /^(?:\d+|-)\t(?:\d+|-)\t/.test(line); line = text.slice(at, at + 40)) {
    at = fieldEnd(at, /^\S+\t\S+\t\0/.test(line) ? 3 : 1); // a name left out: the two of a rename follow
  }
  switch (format) {
    case "raw":
      return text.slice(0, counts);
    case "name-status":
      return records;
    case "name-only":
      return names;
    case "raw-numstat":
      return text.slice(0, at);
    case "numstat":
      return text.slice(counts, at);
    case "hunks":
      return withHunks(records, text.slice(at + 1));
    case "patch":
      return text;
  }
}

/**
 * Each name-status record, then the hunk headers of its part of the patch, up to the function name: the patch shows a
 * type change as two parts, a deletion and an addition.
 */
function withHunks(records: string, patch: string): string {
  const parts = patch
    .split(/^(?=diff --git |\* Unmerged path |Submodule \S+ [0-9a-f]+\.\.)/m)
    .filter((part) => part !== "");
  const fields = records.split("\0");
  let out = "";
  let part = 0;
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i]!;
    const end = i + (/^[RC]/.test(status) ? 3 : 2);
    const name = fields[end - 1]!;
    out += fields.slice(i, end).join("\0") + "\0";
    i = end;
    // git prints no part for a record whose sides it finds equal (a stat alone changed, diff.autoRefreshIndex false)
    for (let n = status === "T" ? 2 : 1; n > 0 && part < parts.length && partOf(parts[part]!, name); --n) {
      const text = parts[part++]!;
      for (const line of text.split("\n")) {
        const head = /^@@ -\S+ \+\S+ @@/.exec(line);
        if (head !== null) {
          out += `${head[0]}\n`;
        }
      }
    }
  }
  return out;
}

/** C escapes git writes in a quoted name, but for an octal byte's. */
const ESCAPED: Readonly<Record<string, string>> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** Whether the patch's `part` is of the file `name`: told by its diff --git line, its b/ name C-quoted where git
 *  quotes it, each byte one character as the patch is read. */
function partOf(part: string, name: string): boolean {
  const head = part.slice(0, part.indexOf("\n"));
  if (!head.startsWith("diff --git ")) {
    return true;
  }
  const quoted = / "b\/((?:[^"\\]|\\.)*)"$/.exec(head)?.[1];
  const unquoted = quoted?.replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (ESCAPED[code] ?? code),
  );
  return unquoted === undefined ? head.endsWith(` b/${name}`) : unquoted === name;
}

/** A work tree of git worktree list, its lines each ended by a NUL. */
function worktreeOf(record: string): GitWorktree {
  const fields = new Map(
    record.split("\0").map((line): [string, string] => {
      const end = line.indexOf(" ");
      return end < 0 ? [line, ""] : [line.slice(0, end), line.slice(end + 1)];
    }),
  );
  const head = fields.get("HEAD");
  return {
    path: fields.get("worktree")!,
    head: head === undefined || /^0+$/.test(head) ? null : head,
    branch: fields.get("branch") ?? null,
    bare: fields.has("bare"),
    detached: fields.has("detached"),
    locked: fields.get("locked") ?? null,
    prunable: fields.has("prunable"),
  };
}
