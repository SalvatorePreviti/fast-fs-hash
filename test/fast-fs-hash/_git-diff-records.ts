/** What diffRecords() gives, read from what git prints for the same sides. */

import type { GitDiffFile, GitDiffHunk, GitDiffRecords, GitLineRange } from "fast-fs-hash";

type Run = { -readonly [Key in keyof GitLineRange]: GitLineRange[Key] };

const isStatus = (letter: string): letter is GitDiffFile["status"] => /^[ACDMRTU]$/.test(letter);

const utf8 = (latin1: string): string => Buffer.from(latin1, "latin1").toString();

/** `run`, begun at the next line of each side, as git heads it: a side of none by the line before. */
const headed = (run: Run): GitLineRange => ({
  oldStart: run.oldStart - (run.oldCount === 0 ? 1 : 0),
  oldCount: run.oldCount,
  newStart: run.newStart - (run.newCount === 0 ? 1 : 0),
  newCount: run.newCount,
});

/** The hunks of a file's part of a patch, which starts at `base` in it. */
function hunksOf(part: string, base: number): GitDiffHunk[] {
  const hunks: GitDiffHunk[] = [];
  const heads = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ([^\n]*))?\n/gm;
  for (let head = heads.exec(part); head !== null; head = heads.exec(part)) {
    const [oldStart, newStart] = [Number(head[1]), Number(head[3])];
    const [oldCount, newCount] = [Number(head[2] ?? 1), Number(head[4] ?? 1)];
    const next: Run = {
      oldStart: oldStart + (oldCount === 0 ? 1 : 0),
      oldCount: 0,
      newStart: newStart + (newCount === 0 ? 1 : 0),
      newCount: 0,
    };
    const runs: Run[] = [];
    let run = next;
    let at = heads.lastIndex;
    for (let left = oldCount + newCount; left > 0 || part[at] === "\\"; at = part.indexOf("\n", at) + 1) {
      const mark = part[at];
      if (mark === " ") {
        run = next;
      } else if (mark !== "\\" && run === next) {
        run = { ...next };
        runs.push(run);
      }
      if (mark === " " || mark === "-") {
        next.oldStart += 1;
        run.oldCount += mark === "-" ? 1 : 0;
        left -= 1;
      }
      if (mark === " " || mark === "+") {
        next.newStart += 1;
        run.newCount += mark === "+" ? 1 : 0;
        left -= 1;
      }
    }
    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      heading: utf8(head[5] ?? ""),
      runs: runs.map(headed),
      textStart: base + head.index,
      textEnd: base + at,
    });
    heads.lastIndex = at;
  }
  return hunks;
}

/** The names --numstat -z lists, no file whose stat alone changed among them, and whether each is binary. */
function binariesOf(numstat: string): Map<string, boolean> {
  const names = new Map<string, boolean>();
  const fields = numstat.split("\0").slice(0, -1);
  for (let i = 0; i < fields.length; ++i) {
    const [, added, name] = /^(\S+)\t\S+\t([^]*)$/.exec(fields[i]!)!;
    if (name === "") {
      i += 2; // a renamed one's names follow, each a field
    }
    names.set(name || fields[i]!, added === "-");
  }
  return names;
}

/** What git prints with --raw -z, --numstat -z and -p, each in latin1, as records. */
export function gitRecords(raw: string, numstat: string, patch: string): GitDiffRecords {
  const binaries = binariesOf(numstat);
  const parts = patch.split(/^(?=diff --git |\* Unmerged path )/m);
  const fields = raw.split("\0").slice(0, -1);
  const files: GitDiffFile[] = [];
  let at = 0;
  for (let i = 0; i < fields.length; ++i) {
    const [oldMode, newMode, , , scored] = fields[i]!.slice(1).split(" ");
    const status = scored!.charAt(0);
    if (!isStatus(status)) {
      throw new Error(`no status of git's: ${scored}`);
    }
    const oldPath = status === "R" ? utf8(fields[++i]!) : null;
    const path = fields[++i]!;
    const binary = binaries.get(path);
    if (binary !== undefined) {
      const part = parts.splice(0, status === "T" ? 2 : 1).join("");
      files.push({
        status,
        path: utf8(path),
        oldPath,
        oldMode: Number.parseInt(oldMode!, 8),
        newMode: Number.parseInt(newMode!, 8),
        binary,
        hunks: hunksOf(part, at),
        textStart: at,
        textEnd: (at += part.length),
      });
    }
  }
  if (at !== patch.length) {
    throw new Error(`git's patch has more files than --numstat: ${parts.join("")}`);
  }
  return { files, text: Buffer.from(patch, "latin1") };
}

/** `records` as they are with no text asked for. */
export const withoutText = (records: GitDiffRecords): GitDiffRecords => ({
  files: records.files.map((file) => ({
    ...file,
    hunks: file.hunks.map((hunk) => ({ ...hunk, textStart: 0, textEnd: 0 })),
    textStart: 0,
    textEnd: 0,
  })),
  text: null,
});
