/** Repositories made for a test file, and how a question is put to git there: what a kept fixture is known by. What is
 *  asked, and what is made of the answer, is in _git-cases.ts. */

import {
  existsSync,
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

import { expect } from "vite-plus/test";

import type { Files } from "./_git-import";
import { commitFirst, dataOf, filesOf, imported, importFirst } from "./_git-import";
import { gitIs } from "./_git-version";
import type { Answers } from "./_kept";
import { isKept, keeper, madeIn } from "./_kept";
import type { Env, GitEnd, GitRun } from "./_run-git";
import { askGit, askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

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

export const namesOf = (listed: Buffer): string[] => listed.toString().split("\0").slice(0, -1);

export const zeroEnded = (names: readonly string[]): string => names.map((name) => `${name}\0`).join("");

/** The repositories of one test file. git is started with no config but the repository's own and that of an empty
 *  home. */
export class GitFixtures {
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
  /** The time of the home when it was last found empty. */
  #emptyHome = 0;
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
    // Empty as nearly always: told by its time, a look at which costs a twentieth of a listing
    const time = statSync(home).mtimeMs;
    const isEmpty = time === this.#emptyHome || readdirSync(home).length === 0;
    if (isEmpty && Date.now() - time > 50) {
      this.#emptyHome = time; // one changed at this moment may change again at the same time by the volume's clock
    }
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
  protected async end(cwd: string, args: readonly string[], env: Env, input?: string): Promise<GitEnd> {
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
    return this.asked(cwd, args, env, input);
  }

  /** {@link ask}, by a copy of the index of `by.dir` with its untracked files where asked, else by the index itself. */
  protected async asked(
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
}
