import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll } from "vite-plus/test";

/** git with no user or system config, a fixed identity. */
export const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/** Without the upkeep a commit leaves running in .git/objects, where a copy or a wipe of the work tree meets it. */
export function git(cwd: string, ...args: (string | { input: string })[]): string {
  const last = args.at(-1);
  const input = typeof last === "object" ? last.input : undefined;
  const argv = args.filter((arg) => typeof arg === "string");
  return execFileSync("git", ["-c", "maintenance.auto=false", ...argv], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    input,
  }).trim();
}

/** Builds a work tree with one commit of a.txt on branch main in dir. */
export function buildRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "1");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-qm", "a");
}

/**
 * Work trees each built once in templatesDir by its first use, then copied (a git process costs ~0.4 s on Windows).
 * Returns a maker: maker(name, build)(dir) copies the tree build made into dir and returns dir's real path.
 */
export function gitTemplates(
  templatesDir: string,
): (name: string, build: (dir: string) => void) => (dir: string) => string {
  const built = new Set<string>();
  afterAll(() => rmSync(templatesDir, { recursive: true, force: true }));
  return (name, build) => (dir) => {
    const template = join(templatesDir, name);
    if (!built.has(name)) {
      rmSync(template, { recursive: true, force: true });
      mkdirSync(template, { recursive: true });
      build(template);
      built.add(name);
    }
    cpSync(template, dir, { recursive: true, preserveTimestamps: true });
    return realpathSync(dir);
  };
}
