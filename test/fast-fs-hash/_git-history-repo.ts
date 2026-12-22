/** Repositories with generated histories, and what the real git answers about them. */

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { GitRepository } from "fast-fs-hash";

import { numbers } from "./_git-untracked-tree";
import { gitIs } from "./_git-version";
import { madeIn } from "./_kept";
import type { Env } from "./_run-git";
import { askGitSync, runGit } from "./_run-git";

/** `git init`'s options for the formats git 2 makes a repository in and those git 3 does, as this git knows them. */
export const FORMATS: readonly (readonly [string, readonly string[]])[] = [
  ["git 2's formats", ["--object-format=sha1"]],
  ["git 3's formats", ["--object-format=sha256", ...(gitIs(45) ? ["--ref-format=reftable"] : [])]],
];

/** Commits by number, each one's parents below it. */
export interface History {
  readonly ids: readonly string[];
  readonly parents: readonly (readonly number[])[];
  readonly times: readonly number[];
}

/** git with no config but the repository's, and repositories below `root`. */
export class Git {
  public readonly env: Env;
  private seq = 0;
  private readonly opened = new Map<string, GitRepository>();

  public constructor(public readonly root: string) {
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "xdg"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_AUTHOR_DATE: "1700000000 +0000",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_COMMITTER_DATE: "1700000000 +0000",
    };
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
  }

  /** The repository at `root`, one object for all that is asked of it. */
  public open(root: string): GitRepository {
    const repository = this.opened.get(root) ?? new GitRepository({ root, env: this.env });
    this.opened.set(root, repository);
    return repository;
  }

  public run(cwd: string, args: readonly string[], input?: string | Buffer, env = this.env): Buffer {
    return runGit(cwd, args, { env, input });
  }

  /** What it printed, nothing where it found none, or null where it failed. */
  public ask(cwd: string, args: readonly string[], env = this.env): string | null {
    const { code, out } = askGitSync(cwd, args, { env });
    return code === 0 || code === 1 ? out.toString("latin1") : null;
  }

  public line(cwd: string, ...args: string[]): string {
    return this.run(cwd, args).toString("latin1").trim();
  }

  public lines(cwd: string, ...args: string[]): string[] {
    return this.run(cwd, args).toString("latin1").split("\n").filter(Boolean);
  }

  public init(args: readonly string[] = []): string {
    const dir = join(madeIn(this.root), `r${this.seq++}`);
    mkdirSync(dir);
    this.run(dir, ["init", "-q", "-b", "main", ...args]);
    return realpathSync(dir);
  }

  /** A copy of the repository at `dir` in a folder of its own, for a test to change: `dir` stays as made. */
  public copy(dir: string): string {
    const to = join(madeIn(this.root), `r${this.seq++}`);
    cpSync(dir, to, { recursive: true });
    return realpathSync(to);
  }

  /** An object written as it is, whatever it holds; its id. */
  public write(dir: string, type: string, content: string | Buffer): string {
    const args = ["hash-object", "-w", "-t", type, "--literally", "--stdin"];
    return this.run(dir, args, content).toString().trim();
  }

  /** The commits of `history`, each on a branch `b<number>` and with a file of its own content. The branches but the
   *  last are packed: a file for each would be most of what a history writes. */
  public import(dir: string, parents: readonly (readonly number[])[], times: readonly number[]): History {
    const marks = join(dir, ".git", "marks");
    const last = `refs/heads/b${parents.length - 1}`;
    const input = parents.map((of, i) => {
      const [first, ...others] = of;
      const from = first === undefined ? "" : `from :${first + 1}\n`;
      const merges = others.map((other) => `merge :${other + 1}\n`).join("");
      const message = `commit ${i}\n\nword${i % 10} of ${i}\n`;
      const head = `reset ${last}\ncommit ${last}\nmark :${i + 1}\ncommitter t <t@t> ${times[i]} +0000\n`;
      return `${head}data ${message.length}\n${message}${from}${merges}M 100644 inline f${i % 7}\ndata <<.\n${i}\n.\n\n`;
    });
    this.run(dir, ["fast-import", "--quiet", `--export-marks=${marks}`], input.join(""));
    const ids: string[] = [];
    for (const line of readFileSync(marks, "latin1").trim().split("\n")) {
      const [mark, id] = line.split(" ");
      ids[Number(mark!.slice(1)) - 1] = id!;
    }
    const others = ids.slice(0, -1).map((id, i) => ({ id, name: `refs/heads/b${i}` }));
    if (existsSync(join(dir, ".git", "reftable"))) {
      this.run(dir, ["update-ref", "--stdin"], others.map(({ id, name }) => `create ${name} ${id}\n`).join(""));
    } else {
      const packed = others.sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ id, name }) => `${id} ${name}\n`);
      writeFileSync(
        join(dir, ".git", "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted \n${packed.join("")}`,
      );
    }
    return { ids, parents, times };
  }
}

/** The shape of a history of `size` commits: merges of two to four, several roots, equal times and, `skewed`, clocks
 *  that put a commit before its parents. */
export function shape(seed: number, size: number, skewed: boolean): Pick<History, "parents" | "times"> {
  const pick = numbers(seed);
  const parents = Array.from({ length: size }, (_, i) => {
    const of = new Set<number>();
    if (i > 0 && pick(60) !== 0) {
      of.add(Math.max(0, i - 1 - pick(8)));
      const more = pick(10) < 3 ? 1 : pick(30) === 0 ? 3 : 0;
      for (let k = 0; k < more; ++k) {
        of.add(Math.max(0, i - 1 - pick(30)));
      }
    }
    return [...of];
  });
  const times = parents.map((_, i) => {
    const off = skewed && pick(5) === 0 ? (pick(2) === 0 ? -1 : 1) * pick(size) : 0;
    return 1700000000 + i - (i % 2) + off;
  });
  return { parents, times };
}

/** What each commit leads to, itself too. */
export function reach(parents: readonly (readonly number[])[]): Set<number>[] {
  const all: Set<number>[] = [];
  for (const [i, of] of parents.entries()) {
    all.push(new Set([i, ...of.flatMap((parent) => [...all[parent]!])]));
  }
  return all;
}

/** `count` pairs of numbers below `size`. */
export function pairsOf(seed: number, size: number, count: number): [number, number][] {
  const pick = numbers(seed);
  return Array.from({ length: count }, () => [pick(size), pick(size)]);
}
