/** Commits made by git fast-import: every object in one pack, where git add and git commit make seven files and folders
 *  of each. */

import { isAbsolute } from "node:path";

import type { GitRun } from "./_run-git";
import { runGit } from "./_run-git";

export type Files = Readonly<Record<string, string | Buffer>>;

/** `text` as git fast-import reads it. */
export const dataOf = (text: string | Buffer): (string | Buffer)[] => [`data ${Buffer.byteLength(text)}\n`, text, "\n"];

const quoted = (name: string): string =>
  /^"|\n/.test(name) ? `"${name.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"` : name;

/** The files of a commit, as git fast-import reads them. */
export const filesOf = (files: Files): (string | Buffer)[] =>
  Object.entries(files).flatMap(([name, text]) => [`M 100644 inline ${quoted(name)}\n`, ...dataOf(text)]);

/** Runs git fast-import in `dir`; the ids of the marks `parts` ask for. */
export function imported(dir: string, parts: readonly (string | Buffer)[], run?: GitRun, unpackLimit = 0): string[] {
  const input = Buffer.concat(parts.map((part) => Buffer.from(part)));
  const args = ["-c", `fastimport.unpackLimit=${unpackLimit}`, "fast-import", "--quiet"];
  return runGit(dir, args, { ...run, input })
    .toString()
    .trimEnd()
    .split("\n");
}

/** Whether a rule of a .gitignore may ignore one of `names`: told by the last part of each rule alone, so at times true
 *  where git ignores none. */
function mayIgnore(rules: string, names: readonly string[]): boolean {
  const parts = names.flatMap((name) => name.toLowerCase().split("/"));
  return rules.split(/\r?\n/).some((rule) => {
    const last = rule.trim().replace(/\/+$/, "").split("/").at(-1)!.toLowerCase();
    if (last === "" || rule.startsWith("#") || rule.startsWith("!")) {
      return false;
    }
    const literal = last
      .replace(/[.+^$(){}|]/g, "\\$&")
      .replace(/\*+/g, ".*")
      .replaceAll("?", ".");
    return /[[\]\\]/.test(last) || parts.some((part) => new RegExp(`^${literal}$`).test(part));
  });
}

/** Whether git add, with no rule but those of `files`, takes each as it is written: none ignored, none converted. */
function takesAll(files: Files): boolean {
  const names = Object.keys(files);
  return Object.entries(files).every(([name, text]) => {
    const own = /(?:^|\/)(\.git[^/]*)(.*)$/.exec(name);
    return (
      !isAbsolute(name) &&
      (own === null ||
        (own[1] === ".gitattributes" && !/text|eol|crlf|filter|ident|encoding/.test(text.toString("latin1"))) ||
        (own[1] === ".gitignore" && !mayIgnore(text.toString("latin1"), names)))
    );
  });
}

interface FirstCommit extends GitRun {
  readonly branch?: string;
  readonly message?: string;
}

/** The first commit of a repository, of `files` as they are, none of them on disk and no index of them. */
export function importFirst(
  dir: string,
  files: Files,
  { branch = "main", message = "c", ...run }: FirstCommit = {},
): void {
  const env = run.env ?? process.env;
  const now = `${Math.floor(Date.now() / 1000)} +0000`;
  const by = (who: string) =>
    `${who.toLowerCase()} ${env[`GIT_${who}_NAME`]} <${env[`GIT_${who}_EMAIL`]}> ${env[`GIT_${who}_DATE`] ?? now}\n`;
  const head = [`commit refs/heads/${branch}\n`, by("AUTHOR"), by("COMMITTER"), ...dataOf(`${message}\n`)];
  imported(dir, [...head, ...filesOf(files)], run);
}

/** Commits `files`, all there is in the new repository at `dir`, as git add -A and git commit do and with their id; two
 *  gits either way. */
export function commitFirst(dir: string, files: Files, { branch, message = "c", ...run }: FirstCommit = {}): void {
  if (takesAll(files) && run.loose !== true) {
    importFirst(dir, files, { branch, message, ...run });
    runGit(dir, ["add", "-A"], run); // of what the pack holds: it writes the index alone
  } else {
    runGit(dir, ["add", "-A"], run);
    runGit(dir, ["commit", "-q", "--allow-empty", "-m", message], run);
  }
}
