import { execFile, execFileSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import type {
  GitConfigEntry,
  GitConfigOptions,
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

import { gitIs } from "./_git-version";
import { tmpRoot } from "./_tmp-root";

type Env = Readonly<Record<string, string | undefined>>;

/** Where a question is asked: the folder git is started in, default the repository's, and its environment. */
interface Asked {
  readonly root?: string;
  readonly env?: Env;
}

/** git init's options for git 2's formats and for git 3's, where the installed git knows the second (2.45). */
export const FORMATS: readonly [name: string, init: readonly string[]][] = gitIs(45)
  ? [
      ["git 2's formats", ["--object-format=sha1", "--ref-format=files"]],
      ["git 3's formats", ["--object-format=sha256", "--ref-format=reftable"]],
    ]
  : [["git 2's formats", []]];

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

const namesOf = (listed: Buffer): string[] => listed.toString().split("\0").slice(0, -1);

const zeroEnded = (names: readonly string[]): string => names.map((name) => `${name}\0`).join("");

/**
 * The repositories of one test file, and the questions asked both of git and of GitRepository there, git's answer being
 * the one expected. git is started with no config but the repository's own and that of an empty home.
 */
export class GitCases {
  /** The file's folder, `/`-separated; its home is `home` in it. */
  public readonly dir: string;
  public readonly env: Env;
  /** The last git {@link ask} gave null for: its arguments, its exit code and what it said. */
  public failure = "";
  #made = 0;

  public constructor(name: string) {
    const dir = tmpRoot(name).replaceAll("\\", "/");
    this.dir = dir;
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      HOME: `${dir}/home`,
      XDG_CONFIG_HOME: `${dir}/home/xdg`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@b.c",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@b.c",
      GIT_AUTHOR_DATE: "1700000000 +0000",
      GIT_COMMITTER_DATE: "1700000000 +0000",
    };
    this.clean();
    mkdirSync(`${dir}/home`, { recursive: true });
  }

  public clean(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** What git prints, its last line end cut; throws where it fails. */
  public git(cwd: string, ...args: string[]): string {
    return this.gitIn(cwd, undefined, ...args);
  }

  /** {@link git} reading `input`, from a file: on macOS one reading a pipe of execFileSync was seen to wait for
   *  ever. Without the upkeep a commit leaves running. */
  public gitIn(cwd: string, input: string | Buffer | undefined, ...args: string[]): string {
    const all = ["-c", "maintenance.auto=false", ...args];
    const held = `${this.dir}/home/.stdin`;
    if (input !== undefined) {
      writeFileSync(held, input);
    }
    const stdin = input === undefined ? "ignore" : openSync(held, "r");
    try {
      return execFileSync("git", all, { cwd, env: this.env, maxBuffer: 1 << 28, stdio: [stdin, "pipe", "pipe"] })
        .toString()
        .trimEnd();
    } finally {
      if (typeof stdin === "number") {
        closeSync(stdin);
      }
    }
  }

  /** What git prints, writing no index; null where it fails, an exit code of 1 being a plain no. */
  public ask(cwd: string, args: readonly string[], env: Env = this.env, input = ""): Promise<Buffer | null> {
    return new Promise((done, failed) => {
      const own = { ...env, PWD: cwd, GIT_OPTIONAL_LOCKS: "0" };
      const options = { cwd, env: own, encoding: "buffer", maxBuffer: 1 << 28 } as const;
      const child = execFile("git", args, options, (error, out, said) => {
        if (error === null || error.code === 1) {
          done(out);
        } else if (typeof error.code === "number" || error.signal) {
          this.failure = `git ${args.join(" ")}: exit ${error.code ?? error.signal}: ${said.toString().trimEnd()}`;
          done(null);
        } else {
          failed(error);
        }
      });
      // git may end before it has read all, where it fails
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    });
  }

  /** A new repository on the branch main. */
  public init(...options: string[]): string {
    const dir = `${this.dir}/r${this.#made++}`;
    this.git(this.dir, "init", "-q", "-b", "main", ...options, dir);
    return dir;
  }

  /** A new repository whose one commit holds `files`. */
  public repo(files: Readonly<Record<string, string | Buffer>>, ...options: string[]): string {
    const dir = this.init(...options);
    this.puts(dir, files);
    this.git(dir, "add", "-A");
    this.git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    return dir;
  }

  public puts(dir: string, files: Readonly<Record<string, string | Buffer>>): void {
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

  /** Puts `rows` on disk and in the index, with no stat git could trust, and commits the index. */
  public stage(
    dir: string,
    rows: readonly (readonly [name: string, indexed: string | Buffer, onDisk: string | Buffer])[],
  ): void {
    const texts = [...new Set(rows.map((row) => row[1]))];
    const held = `${this.dir}/blobs`;
    this.puts(held, Object.fromEntries(texts.map((text, i) => [String(i), text])));
    const ids = this.git(dir, "hash-object", "-w", "--no-filters", ...texts.map((_, i) => `${held}/${i}`)).split("\n");
    rmSync(held, { recursive: true });
    const idOf = new Map(texts.map((text, i) => [text, ids[i]]));
    const info = rows.map(([name, indexed]) => `100644 ${idOf.get(indexed)}\t${name}\0`);
    this.gitIn(dir, info.join(""), "update-index", "-z", "--index-info");
    this.git(dir, "commit", "-q", "-m", "c"); // which records the stat of a file on disk that is its entry's
    this.puts(dir, Object.fromEntries(rows.map(([name, , onDisk]) => [name, onDisk])));
  }

  /** Expects git's status of `names`, and its hunks for what changes; gives how many are of each status. */
  public async expectSame(dir: string, names: readonly string[], env: Env = this.env) {
    const index = readFileSync(`${dir}/.git/index`);
    const ours = this.repository(dir, env).statusSync(names.map((name) => `${dir}/${name}`));
    const says = await this.states(dir, names, false, env);
    if (says === null) {
      throw new Error(this.failure);
    }
    writeFileSync(`${dir}/.git/index`, index); // git diff writes the stats it found, and nothing is compared after
    const wrong = names.flatMap((name, i) => (ours[i] === says[i] ? [] : [[name, says[i], ours[i]]]));
    expect(wrong, "[name, git's, ours]").toEqual([]);
    await this.expectDiff(dir, { format: "hunks" }, { env });
    const count = (state: string) => says.filter((each) => each === state).length;
    return { clean: count("clean"), modified: count("modified") };
  }

  public repository(root: string, env: Env = this.env): GitRepository {
    return new GitRepository({ root, env });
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
    const [changes, entries, untracked, left] = await Promise.all([
      this.ask(dir, diff, env),
      this.ask(dir, ["ls-files", "-z"], env),
      this.ask(dir, others, env),
      ignored ? this.ask(dir, [...others, "--ignored", "--exclude-standard"], env) : Buffer.alloc(0),
    ]);
    if (changes === null || entries === null || untracked === null || left === null) {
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
    const tracked = new Set(namesOf(entries));
    const folders = new Set(Array.from(tracked).flatMap((name) => parents(name)));
    const unknown = new Set(namesOf(untracked));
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
      return folders.has(name) ? "tracked" : "unknown";
    });
  }

  /**
   * Expects the state `expected` gives each name, git's and GitRepository's, `"unknown"` being one git lists nowhere.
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
    const forms = [options, { ...options, stage: true }];
    const says = await Promise.all(
      forms.map((form) =>
        this.ask(dir, ["ls-files", "-z", ...(form.stage ? ["-s"] : []), ...literals(options.folders)], env),
      ),
    );
    const repository = this.repository(root, env);
    const texts = says.map((said) => said?.toString() ?? null);
    expect(forms.map((form) => repository.trackedSync(form)?.toString() ?? null)).toEqual(texts);
    return says[0] === null ? [] : namesOf(says[0]!);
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
    const { root = dir, env = this.env } = asked;
    const says = await Promise.all(UNTRACKED_FORMS.map((form) => this.ask(dir, untrackedArgs(form, folders), env)));
    const repository = this.repository(root, env);
    const rows = (lists: readonly (Buffer | null)[]) =>
      lists.map((list, i) => [JSON.stringify(UNTRACKED_FORMS[i]), list?.toString() ?? null]);
    const ours = UNTRACKED_FORMS.map((form) => repository.untrackedSync(folders ? { ...form, folders } : form));
    expect(rows(ours), `in ${folders?.join() ?? "every folder"}`).toEqual(rows(says));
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
    const says = await Promise.all(
      UNTRACKED_MODES.map((untracked) =>
        this.ask(dir, [...status, `--untracked-files=${untracked}`, "--", ...names], env),
      ),
    );
    const repository = this.repository(root, env);
    const rows = (lists: readonly (Buffer | null)[]) =>
      lists.map((list, i) => [UNTRACKED_MODES[i], list && namesOf(list)]);
    const ours = UNTRACKED_MODES.map((untracked) => repository.changesSync({ untracked, folders, pathspecs, renames }));
    expect(rows(ours), `changes in ${pathspecs?.join(" ") ?? folders?.join() ?? "every folder"}`).toEqual(rows(says));
    return says[0] ? namesOf(says[0]) : [];
  }

  /** What git diff prints for the options, the untracked files put in a copy of the index where they ask for them. */
  public async diff(dir: string, options: GitDiffOptions, asked: Asked = {}): Promise<string | null> {
    const { root = dir, env = this.env } = asked;
    // From a copy of the index: git diff rewrites it where only a file's stat moved, GIT_OPTIONAL_LOCKS=0 or not
    const own = options.to === undefined ? await this.#copied(dir, env, options.untracked === true) : env;
    const said = await this.ask(root, diffArgs(options), own);
    if (options.format !== "hunks" || said === null) {
      return said?.toString("latin1") ?? null;
    }
    const patch = await this.ask(root, patchArgs(options), own);
    return patch === null ? null : withHunks(said.toString("latin1"), patch.toString("latin1"));
  }

  /** `env` with a copy of the index of `dir`, its `untracked` files in it by `git add --intent-to-add`. */
  async #copied(dir: string, env: Env, untracked: boolean): Promise<Env> {
    const copy = `${this.dir}/index-${this.#made++}`;
    const own = { ...env, GIT_INDEX_FILE: copy };
    const gitDir = await this.ask(dir, ["rev-parse", "--absolute-git-dir"]);
    const index = `${gitDir!.toString().trimEnd()}/index`;
    if (existsSync(index)) {
      cpSync(index, copy, { preserveTimestamps: true }); // the files as new as the index are told by its time
    }
    if (!untracked) {
      return own;
    }
    const names = (await this.ask(dir, ["ls-files", "-z", "--others", "--exclude-standard"], own))!.toString();
    if (names !== "") {
      const add = ["--literal-pathspecs", "-c", "advice.addEmbeddedRepo=false", "add", "--intent-to-add"];
      const literal = Object.fromEntries(Object.entries(own).filter(([key]) => !key.endsWith("_PATHSPECS")));
      const added = await this.ask(dir, [...add, "--pathspec-from-file=-", "--pathspec-file-nul"], literal, names);
      expect(added, "git add --intent-to-add").not.toBeNull();
    }
    return own;
  }

  /** Expects git's list of the changes the options ask for, and gives git's. */
  public async expectDiff(dir: string, options: GitDiffOptions, asked: Asked = {}): Promise<string | null> {
    const { root = dir, env = this.env } = asked;
    const text = await this.diff(dir, options, asked);
    const ours = this.repository(root, env).diffSync(options)?.toString("latin1") ?? null;
    expect(ours, JSON.stringify(options)).toEqual(text);
    return text;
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
   * Expects of each absolute path what git, asked for it alone in `root`, says of it, and gives that: whether it is
   * ignored, its attribute `k`, its state; null and "unknown" where git fails.
   */
  public async expectPlaced(
    root: string,
    paths: readonly string[],
    env: Env = this.env,
  ): Promise<Record<string, Placed>> {
    const says: Placed[] = [];
    for (const path of paths) {
      says.push(await this.#placed(root, path, env)); // in turn: four processes each
    }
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

  async #placed(root: string, path: string, env: Env): Promise<Placed> {
    const status = ["status", "--porcelain", "-z", "-uall", "--ignored", "--no-renames"];
    const [left, attribute, entries, changes] = await Promise.all([
      this.ask(root, ["check-ignore", "--no-index", "--", path], env),
      this.ask(root, ["check-attr", "-z", "k", "--", path], env),
      this.ask(root, ["--literal-pathspecs", "ls-files", "--full-name", "-z", "--", path], env),
      this.ask(root, ["--literal-pathspecs", ...status, "--", path], env),
    ]);
    const state = entries === null || changes === null ? "unknown" : stateOf(path, namesOf(entries), namesOf(changes));
    return [left && left.length > 0, attribute && namesOf(attribute)[2]!, state];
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

  /** The id git gives each of `revisions`, asked one by one in `root`, null where it fails: as GitRepository does. */
  public async expectRevisions(
    root: string,
    revisions: readonly string[],
    env: Env = this.env,
    opens = true, // whether git takes the config
  ): Promise<(string | null)[]> {
    const ids = await Promise.all(
      revisions.map(async (revision) => {
        const said = await this.ask(root, ["rev-parse", "--verify", "-q", "--end-of-options", revision], env);
        return said?.toString().match(/^[0-9a-f]{40,64}$/m)?.[0] ?? null;
      }),
    );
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

/** The state of `path` by the entries git lists for it and their changes: its own, or "tracked" for a folder's. */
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
  return entries.length > 0 ? "clean" : "unknown";
}

function parents(name: string): string[] {
  const parts = name.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

function untrackedArgs(form: GitUntrackedOptions, folders: readonly string[] | undefined): string[] {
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
  return args.concat(literals(folders));
}

export function diffArgs(options: GitDiffOptions): string[] {
  const { from = "HEAD", mergeBase, to, format = "raw", filter, renames, folders, pathspecs } = options;
  const flags =
    format === "raw-numstat"
      ? ["--raw", "--numstat"]
      : [format === "raw" ? "--raw" : format === "hunks" ? "--name-status" : `--${format}`];
  const args = ["diff", ...flags, "--no-abbrev", "-z"];
  args.push("--no-ext-diff", "--no-textconv", "--ignore-submodules=untracked");
  args.push(...(mergeBase ? ["--merge-base"] : []));
  args.push(...(renames ? ["-M", "-l0"] : ["--no-renames"]));
  if (filter !== undefined) {
    args.push(`--diff-filter=${filter}`);
  }
  if (typeof to === "object") {
    args.push("--cached");
  }
  return args.concat(from, typeof to === "string" ? to : [], "--", pathspecs ?? literals(folders).slice(1));
}

/** git diff -U0's arguments for the options, its hunk headers the hunks format's. */
function patchArgs(options: GitDiffOptions): string[] {
  const args = diffArgs(options).filter((arg) => arg !== "--name-status" && arg !== "-z");
  args.splice(1, 0, "-p", "-U0", "--inter-hunk-context=0", "--no-color");
  return args;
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
    out += fields.slice(i, end).join("\0") + "\0";
    i = end;
    for (const text of parts.slice(part, (part += status === "T" ? 2 : 1))) {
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
