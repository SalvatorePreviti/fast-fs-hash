/**
 * Native answers as records: refs, worktrees, lines, a diff's files.
 *
 * @module
 */

import { constants } from "node:buffer";

import type { NativeGitDiffRecords } from "../core/init-native";
import type {
  GitDiffFile,
  GitDiffHunk,
  GitDiffRecords,
  GitLineRange,
  GitLineSpan,
  GitLogFile,
  GitLogRecord,
  GitMovedLines,
  GitRef,
  GitSearchLine,
  GitWorktree,
} from "./git-types";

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

/** The refs of a list, a line each as {@link refsOf} reads them, none empty; a Buffer where no string holds it. */
export function refListOf(text: string | Buffer | null): GitRef[] | null {
  if (text === null) {
    return null;
  }
  return (typeof text === "string" ? text.split("\n").slice(0, -1) : recordsOf(text, "\n", "utf8")).map(refOf);
}

/** The lines of searchLines()' bytes. A name may hold a `\n`, a line's text none: what has no NUL is a name's part. */
export function searchLinesOf(bytes: Buffer | null): GitSearchLine[] | null {
  if (bytes === null) {
    return null;
  }
  const lines: GitSearchLine[] = [];
  let name = "";
  for (const part of recordsOf(bytes, "\n", "utf8")) {
    const named = part.indexOf("\0");
    if (named < 0) {
      name += `${part}\n`;
      continue;
    }
    const numbered = part.indexOf("\0", named + 1);
    const path = name + part.slice(0, named);
    lines.push({ path, line: Number(part.slice(named + 1, numbered)), text: part.slice(numbered + 1) });
    name = "";
  }
  return lines;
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

/** logRecords()'s answer: of each commit its id, a boundary's after a `-`, the fields of git's name-status for each
 *  file, and an empty one. */
export function logRecordsOf(bytes: Buffer | null): GitLogRecord[] | null {
  if (bytes === null) {
    return null;
  }
  const fields = recordsOf(bytes, "\0", "utf8");
  const records: GitLogRecord[] = [];
  for (let at = 0; at < fields.length;) {
    const marked = fields[at++]!;
    const boundary = marked.startsWith("-");
    const files: GitLogFile[] = [];
    for (let status = fields[at++]!; status !== ""; status = fields[at++]!) {
      const oldPath = status.length > 1 ? fields[at++]! : null; // a rename has its score
      files.push({ status: status.charAt(0) as GitLogFile["status"], path: fields[at++]!, oldPath });
    }
    records.push({ id: boundary ? marked.slice(1) : marked, boundary, files });
  }
  return records;
}

function rangeAt(numbers: Uint32Array, at: number): GitLineRange {
  return {
    oldStart: numbers[at]!,
    oldCount: numbers[at + 1]!,
    newStart: numbers[at + 2]!,
    newCount: numbers[at + 3]!,
  };
}

/** The `count` spans from numbers[at] on. */
function spansAt(numbers: Uint32Array, at: number, count: number): GitLineSpan[] {
  const spans: GitLineSpan[] = [];
  for (const end = at + count * 2; at < end; at += 2) {
    spans.push({ start: numbers[at]!, count: numbers[at + 1]! });
  }
  return spans;
}

/** diffRecords()'s answer, all of it made at once: it is read more often than not. */
export function diffRecordsOf(native: NativeGitDiffRecords | null): GitDiffRecords | null {
  if (native === null) {
    return null;
  }
  const [numbers, nameBytes, headingBytes, text, spans, nested] = native;
  const names = recordsOf(nameBytes, "\0", "utf8");
  const headings = recordsOf(headingBytes, "\n", "utf8");
  const files: GitDiffFile[] = [];
  let heading = 0;
  let movedAt = 0;
  let textAt = 0; // stays 0 with no text; a double, as a patch may pass 4 GiB
  for (let at = 0; at < numbers.length;) {
    const file = at;
    const hunks: GitDiffHunk[] = [];
    const textStart = textAt;
    at += 6;
    for (let left = numbers[file + 5]!; left !== 0; --left) {
      const hunk = at;
      const runs: GitLineRange[] = [];
      at += 8;
      for (let changes = numbers[hunk + 7]!; changes !== 0; --changes) {
        runs.push(rangeAt(numbers, at));
        at += 4;
      }
      const start = text === null ? 0 : textAt + numbers[hunk]!;
      textAt = text === null ? 0 : start + numbers[hunk + 1]!;
      const found = headings[heading++]!;
      let moved: GitMovedLines | null = null;
      if (spans !== null) {
        const added = movedAt + 2 + spans[movedAt]! * 2;
        const count = spans[movedAt + 1]!;
        moved = { old: spansAt(spans, movedAt + 2, spans[movedAt]!), new: spansAt(spans, added, count) };
        movedAt = added + count * 2;
      }
      hunks.push({
        oldStart: numbers[hunk + 2]!,
        oldCount: numbers[hunk + 3]!,
        newStart: numbers[hunk + 4]!,
        newCount: numbers[hunk + 5]!,
        heading: numbers[hunk + 6] === 0 ? null : found,
        runs,
        moved,
        textStart: start,
        textEnd: textAt,
      });
    }
    textAt += text === null ? 0 : numbers[file + 4]!;
    const marks = numbers[file + 3]!;
    const name = files.length * 2;
    files.push({
      status: String.fromCharCode(numbers[file]!) as GitDiffFile["status"],
      path: names[name]!,
      oldPath: names[name + 1] || null,
      oldMode: numbers[file + 1]!,
      newMode: numbers[file + 2]!,
      binary: (marks & 1) !== 0,
      untracked: (marks & 2) !== 0,
      unread: (marks & 4) !== 0,
      hunks,
      textStart,
      textEnd: textAt,
    });
  }
  return { files, nested: nested === null ? [] : recordsOf(nested, "\0", "utf8"), text };
}
