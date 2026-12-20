/**
 * Native answers' texts as records: refs, worktrees, lines.
 *
 * @module
 */

import { constants } from "node:buffer";

import type { GitRef, GitWorktree } from "./git-types";

const WORKTREE_FIELDS = 5;

/** The records of `bytes` that `end` (one ASCII character) ends, none of what follows the last, decoded at most `most`
 *  bytes at a time cut where one ends: the refs of a large repository are more than a string holds. A record longer
 *  than `most` is decoded whole; past constants.MAX_STRING_LENGTH, toString throws ERR_STRING_TOO_LONG. */
export function recordsOf(
  bytes: Buffer,
  end: "\n" | "\0",
  encoding: "latin1" | "utf8",
  most: number = constants.MAX_STRING_LENGTH,
): string[] {
  const records: string[] = [];
  for (let at = 0; at < bytes.length;) {
    let stop = bytes.length - at > most ? bytes.lastIndexOf(end, at + most - 1) + 1 : bytes.length;
    if (stop <= at) {
      stop = bytes.indexOf(end, at) + 1 || bytes.length; // one record longer than `most`
    }
    const part = bytes.toString(encoding, at, stop).split(end);
    part.pop();
    for (const record of part) {
      records.push(record);
    }
    at = stop;
  }
  return records;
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

/** The refs of refs()' native text: a string, or bytes where no string holds it. A string calls no function of ours, as
 *  the first call of one compiles it: one call's time on a cold start. */
export function refsOf(text: string | Buffer | null): (GitRef | null)[] | null {
  if (text === null) {
    return null;
  }
  const lines = typeof text === "string" ? text.split("\n").slice(0, -1) : recordsOf(text, "\n", "utf8");
  return lines.map((line) => (line === "" ? null : refOf(line)));
}

/** As refsOf, of refList() and mergedInto(). */
export function refListOf(text: string | Buffer | null): GitRef[] | null {
  if (text === null) {
    return null;
  }
  return (typeof text === "string" ? text.split("\n").slice(0, -1) : recordsOf(text, "\n", "utf8")).map(refOf);
}

/** As refsOf, of worktrees(). */
export function worktreesOf(text: string | Buffer | null): GitWorktree[] | null {
  if (text === null) {
    return null;
  }
  const fields = typeof text === "string" ? text.split("\0") : recordsOf(text, "\0", "utf8");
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

/** The lines of a native text of lines, as one string where one holds them. */
export function linesOf(bytes: Buffer | null): string[] | null {
  if (bytes === null) {
    return null;
  }
  return bytes.length <= constants.MAX_STRING_LENGTH
    ? bytes.toString("latin1").split("\n").slice(0, -1)
    : recordsOf(bytes, "\n", "latin1");
}
