/** What diffRecords() gives, read from what git prints for the same sides. */

import type { GitDiffFile, GitDiffHunk, GitDiffRecords, GitLineRange, GitMovedLines } from "fast-fs-hash";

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
      moved: null,
      textStart: base + head.index,
      textEnd: base + at,
    });
    heads.lastIndex = at;
  }
  return hunks;
}

/** The lines moved of each hunk of a patch that has them in reverse. */
export function gitMoved(patch: string): GitMovedLines[] {
  const hunks: { [Side in "old" | "new"]: { start: number; count: number }[] }[] = [];
  const at = { old: 0, new: 0 };
  let left = 0;
  for (const coloured of patch.split("\n")) {
    // oxlint-disable-next-line no-control-regex
    const line = coloured.replaceAll(/\x1b\[[\d;]*m/g, "");
    const head = left === 0 ? /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line) : null;
    if (head !== null) {
      [at.old, at.new] = [Number(head[1]), Number(head[3])];
      left = Number(head[2] ?? 1) + Number(head[4] ?? 1);
      hunks.push({ old: [], new: [] });
    } else if (left > 0 && line[0] !== "\\") {
      for (const [side, mark] of [["old", "-"] as const, ["new", "+"] as const]) {
        if (line[0] === mark || line[0] === " ") {
          const spans = hunks.at(-1)![side];
          const last = spans.at(-1);
          if (coloured.startsWith("\x1b[7m")) {
            if (last !== undefined && last.start + last.count === at[side]) {
              last.count += 1;
            } else {
              spans.push({ start: at[side], count: 1 });
            }
          }
          at[side] += 1;
          left -= 1;
        }
      }
    }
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
        untracked: false,
        unread: false,
        hunks: hunksOf(part, at),
        textStart: at,
        textEnd: (at += part.length),
      });
    }
  }
  if (at !== patch.length) {
    throw new Error(`git's patch has more files than --numstat: ${parts.join("")}`);
  }
  return { files, nested: [], text: Buffer.from(patch, "latin1") };
}

/** `records` with those of the names `git ls-files -z --others` printed marked as untracked. */
export function markUntracked(records: GitDiffRecords, listed: string): GitDiffRecords {
  const others = new Set(listed.split("\0").map((name) => name.replace(/\/$/, "")));
  return { ...records, files: records.files.map((file) => ({ ...file, untracked: others.has(file.path) })) };
}

/** `records` as they are with no text asked for. */
export const withoutText = (records: GitDiffRecords): GitDiffRecords => ({
  files: records.files.map((file) => ({
    ...file,
    hunks: file.hunks.map((hunk) => ({ ...hunk, textStart: 0, textEnd: 0 })),
    textStart: 0,
    textEnd: 0,
  })),
  nested: records.nested,
  text: null,
});
