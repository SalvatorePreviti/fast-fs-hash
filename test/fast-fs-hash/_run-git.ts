/** How the tests start git. */

import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";

import { TMP_ROOTS, tmpRoot } from "./_tmp-root";

export type Env = Readonly<Record<string, string | undefined>>;

export interface GitRun {
  /** Default: this process's own. */
  readonly env?: Env;
  /** What git reads. */
  readonly input?: string | Buffer;
  /** The milliseconds git has, default a minute: no time limit of a test acts while the thread waits for one. */
  readonly limit?: number;
}

/** How git ended. */
export interface GitEnd {
  /** Its exit code, -1 where a signal ended it, which {@link said} then names. */
  readonly code: number;
  readonly out: Buffer;
  /** Its stderr. */
  readonly said: string;
}

const LIMIT = 60_000;

/** Without the upkeep a command may leave running, which would change the objects under a test or a copy of them. */
const QUIET = ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "protocol.file.allow=always"];

const failure = (cwd: string, args: readonly string[], how: string) =>
  new Error(`git ${args.join(" ")} in ${cwd}: ${how}`);

const ending = (code: number | null, signal: string | null, out: Buffer, said: Buffer): GitEnd => ({
  code: code ?? -1,
  out,
  said: `${signal ?? ""} ${said.toString()}`.trim(),
});

let inputs = 0;

/** A git's stdin: a file, as on macOS a child may never be told the end of a pipe spawnSync writes
 *  (nodejs/node#67280). */
function stdinOf(input: string | Buffer | undefined): number | "ignore" {
  if (!input) {
    return "ignore";
  }
  const path = tmpRoot(`git-stdin${inputs++}`);
  mkdirSync(TMP_ROOTS, { recursive: true });
  writeFileSync(path, input);
  const opened = openSync(path, "r");
  rmSync(path);
  return opened;
}

/** Runs `git args` in `cwd`, whatever its exit code; throws where it has not ended at the limit. */
export function askGitSync(cwd: string, args: readonly string[], { env, input, limit = LIMIT }: GitRun = {}): GitEnd {
  const stdin = stdinOf(input);
  const { error, status, signal, stdout, stderr } = spawnSync("git", args, {
    cwd,
    env,
    stdio: [stdin, "pipe", "pipe"],
    maxBuffer: 1 << 28,
    timeout: limit,
    killSignal: "SIGKILL",
  });
  if (stdin !== "ignore") {
    closeSync(stdin);
  }
  if (error !== undefined) {
    throw failure(cwd, args, "code" in error && error.code === "ETIMEDOUT" ? `no end in ${limit} ms` : error.message);
  }
  return ending(status, signal, stdout, stderr);
}

/** {@link askGitSync} without waiting for it. */
export function askGit(
  cwd: string,
  args: readonly string[],
  { env, input, limit = LIMIT }: GitRun = {},
): Promise<GitEnd> {
  return new Promise((done, failed) => {
    const stdin = stdinOf(input);
    const git = spawn("git", args, { cwd, env, stdio: [stdin, "pipe", "pipe"] });
    if (stdin !== "ignore") {
      closeSync(stdin);
    }
    const out: Buffer[] = [];
    const said: Buffer[] = [];
    git.stdout!.on("data", (part: Buffer) => out.push(part));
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
      done(ending(code, signal, Buffer.concat(out), Buffer.concat(said)));
    });
  });
}

/** What `git args` prints in `cwd`; throws where it fails. */
export function runGit(cwd: string, args: readonly string[], run?: GitRun): Buffer {
  const { code, out, said } = askGitSync(cwd, [...QUIET, ...args], run);
  if (code !== 0) {
    throw failure(cwd, args, `exit ${code}: ${said}`);
  }
  return out;
}
