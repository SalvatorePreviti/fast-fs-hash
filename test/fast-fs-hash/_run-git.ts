/** How the tests start git. */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { isProgram } from "./_chosen-git";
import { GIT_TEMPLATE, tmpRoot } from "./_tmp-root";

export type Env = Readonly<Record<string, string | undefined>>;

export interface GitRun {
  /** Default: this process's own. LC_ALL is C in either, as tests compare what git says, and one that names no author
   *  or committer has "a <a@b.c>". */
  readonly env?: Env;
  /** What git reads. */
  readonly input?: string | Buffer;
  /** A file for each blob `git add` stores, for a claim on such a file, in place of one pack of them. */
  readonly loose?: boolean;
  /** False: no reflog, which are five files and folders of each repository. */
  readonly logs?: boolean;
  /** The milliseconds git has, default a minute: no time limit of a test acts while the thread waits for one. */
  readonly limit?: number;
}

/** How git ended. */
export interface GitEnd {
  readonly code: number;
  readonly out: Buffer;
  /** Its stderr. */
  readonly said: string;
}

const LIMIT = 60_000;

/** The git on this process's PATH: on macOS a spawn by name costs a process per folder before git's. */
export const GIT =
  process.platform === "win32"
    ? "git"
    : (process.env["PATH"]
        ?.split(delimiter)
        .map((folder) => join(folder, "git"))
        .find(isProgram) ?? "git");

/** The git the tests start, by its file: two may say one version. */
export function gitProgram(): string {
  try {
    const { size, mtimeMs } = statSync(GIT);
    return `${realpathSync(GIT)} ${size} ${mtimeMs}`;
  } catch {
    return GIT; // on Windows a name alone
  }
}

/** The variable by which _say-git.ts tells the processes of a run which program it asked and, a line below, what
 *  version that is. */
export const GIT_SAID = "FFH_GIT_SAID";

/** What to start for `git` in `env`, the git of another PATH being looked for there. */
const gitOf = (env: Env): string => (env["PATH"] === process.env["PATH"] ? GIT : "git");

/** Without the upkeep a command may leave running, which would change the objects under a test or a copy of them, and
 *  with submodules taken from a folder, which git refuses unless told. */
const QUIET = ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "protocol.file.allow=always"];

const failure = (cwd: string, args: readonly string[], how: string) =>
  new Error(`git ${args.join(" ")} in ${cwd}: ${how}`);

/** Thrown for a git a signal ended, as a crash does: it has no exit code. */
export class GitKilled extends Error {}

const killed = (cwd: string, args: readonly string[], signal: string | null) =>
  new GitKilled(failure(cwd, args, `ended by ${signal}`).message);

/** What a git that makes a repository copies into it: `info` alone, not the 17 files and folders git comes with. */
mkdirSync(join(GIT_TEMPLATE, "info"), { recursive: true });
const MAKES = new Set(["init", "clone", "submodule"]);

/** Who commits, as a machine may name nobody. */
const SOMEBODY = {
  GIT_AUTHOR_NAME: "a",
  GIT_AUTHOR_EMAIL: "a@b.c",
  GIT_COMMITTER_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@b.c",
};

const envOf = (env: Env, args: readonly string[]): Env => ({
  ...(args.some((arg) => MAKES.has(arg)) ? { GIT_TEMPLATE_DIR: GIT_TEMPLATE } : {}),
  ...SOMEBODY,
  ...env,
  LC_ALL: "C",
});

let inputs = 0;
/** Removed by the reaper of the next run, as Vitest ends a worker by a signal: no exit event comes. */
const INPUTS = tmpRoot("git-stdin");
/** The input files no git reads now: written again rather than made anew. */
const free: string[] = [];

/** A git's stdin: a file, as on macOS a child may never be told the end of a pipe spawnSync writes
 *  (nodejs/node#67280); `end` is to be called once git has ended. */
function stdinOf(input: string | Buffer | undefined): { stdin: number | "ignore"; end: () => void } {
  if (!input) {
    return { stdin: "ignore", end: () => {} };
  }
  const path = free.pop() ?? join(INPUTS, String(inputs++));
  mkdirSync(INPUTS, { recursive: true });
  writeFileSync(path, input);
  const stdin = openSync(path, "r");
  return {
    stdin,
    end: () => {
      closeSync(stdin);
      free.push(path);
    },
  };
}

/** Throws where `cwd` is empty, as a folder read before its beforeAll made it: git would run in the checkout. */
function checkFolder(cwd: string, args: readonly string[]): void {
  if (!cwd) {
    throw failure(cwd, args, "no folder");
  }
}

/** Runs `git args` in `cwd`, whatever its exit code; throws where it has none, stopped at the limit or ended by a
 *  signal. */
export function askGitSync(
  cwd: string,
  args: readonly string[],
  { env = process.env, input, limit = LIMIT }: GitRun = {},
): GitEnd {
  checkFolder(cwd, args);
  const { stdin, end } = stdinOf(input);
  const { error, status, signal, stdout, stderr } = spawnSync(gitOf(env), args, {
    argv0: "git",
    cwd,
    env: envOf(env, args),
    stdio: [stdin, "pipe", "pipe"],
    maxBuffer: 1 << 28,
    timeout: limit,
    killSignal: "SIGKILL",
  });
  end();
  if (error !== undefined) {
    throw failure(cwd, args, "code" in error && error.code === "ETIMEDOUT" ? `no end in ${limit} ms` : error.message);
  }
  if (status === null) {
    throw killed(cwd, args, signal);
  }
  return { code: status, out: stdout, said: stderr.toString().trimEnd() };
}

/** The gits of one process that run at once: what it asks past them waits, as more would only share the cores. */
const AT_ONCE = 8;

const line: (() => void)[] = [];
let running = 0;

/** {@link askGitSync} without waiting for it; `sink`, where given, takes git's stdout as it comes, `out` then empty. */
export async function askGit(
  cwd: string,
  args: readonly string[],
  run?: GitRun,
  sink?: (part: Buffer) => void,
): Promise<GitEnd> {
  if (running < AT_ONCE) {
    ++running;
  } else {
    await new Promise<void>((go) => line.push(go));
  }
  try {
    return await started(cwd, args, run, sink);
  } finally {
    const next = line.shift(); // takes this one's place
    if (next === undefined) {
      --running;
    } else {
      next();
    }
  }
}

function started(
  cwd: string,
  args: readonly string[],
  { env = process.env, input, limit = LIMIT }: GitRun = {},
  sink?: (part: Buffer) => void,
): Promise<GitEnd> {
  checkFolder(cwd, args);
  return new Promise((done, failed) => {
    const { stdin, end } = stdinOf(input);
    const git = spawn(gitOf(env), args, {
      argv0: "git",
      cwd,
      env: envOf(env, args),
      stdio: [stdin, "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const said: Buffer[] = [];
    git.stdout!.on("data", sink ?? ((part: Buffer) => out.push(part)));
    git.stderr!.on("data", (part: Buffer) => said.push(part));
    const late = setTimeout(() => {
      git.kill("SIGKILL");
      failed(failure(cwd, args, `no end in ${limit} ms`));
    }, limit);
    git.on("error", (error) => {
      clearTimeout(late);
      failed(failure(cwd, args, error.message));
    });
    git.on("close", (code, signal) => {
      clearTimeout(late);
      end();
      if (code === null) {
        failed(killed(cwd, args, signal));
      } else {
        done({ code, out: Buffer.concat(out), said: Buffer.concat(said).toString().trimEnd() });
      }
    });
  });
}

/** The sha256 of what `git args` prints in `cwd` and its length, never held whole: of an answer too large for a test to
 *  keep twice. Throws where git fails, as {@link readGit}. */
export async function hashGit(
  cwd: string,
  args: readonly string[],
  env: Env = process.env,
): Promise<{ hash: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const { code, said } = await askGit(cwd, args, { env }, (part) => {
    hash.update(part);
    bytes += part.length;
  });
  if (code !== 0) {
    throw failure(cwd, args, `exit ${code}: ${said}`);
  }
  return { hash: hash.digest("hex"), bytes };
}

/** What `git args` prints in `cwd`; throws where it fails. */
export function readGit(cwd: string, args: readonly string[], run?: GitRun): Buffer {
  const { code, out, said } = askGitSync(cwd, args, run);
  if (code !== 0) {
    throw failure(cwd, args, `exit ${code}: ${said}`);
  }
  return out;
}

/** What makes git add stream the blobs it stores into one pack, where each would be four files and folders or more. */
const PACKED = ["-c", "core.bigFileThreshold=1"];

/** What a push starts in the other repository, which takes none of this git's `-c`. */
const RECEIVER = `--receive-pack=git ${QUIET.join(" ")} receive-pack`;

/** {@link readGit} for a command that may write: with {@link QUIET}. */
export const runGit = (cwd: string, args: readonly string[], run?: GitRun): Buffer =>
  readGit(
    cwd,
    [
      ...QUIET,
      ...(args[0] === "add" && run?.loose !== true ? PACKED : []),
      ...(run?.logs === false ? ["-c", "core.logAllRefUpdates=false"] : []),
      ...(args[0] === "push" ? ["push", RECEIVER, ...args.slice(1)] : args),
    ],
    run,
  );
