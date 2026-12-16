import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Any object: the index is never checked against one. */
const OID = "1".repeat(40);

/** Names that sort, fold, compose and match the rules below differently. */
const FOLDERS = ["a", "B", "a.b", "a-b", "build", "dist", "ét".normalize("NFD"), "deep"];
const FILES = ["a", "ab", "x.log", "keep.log", "A.txt", "build", "é.log", ".hidden", "z", "dist"];
const RULES = [
  "*.log",
  "!keep.log",
  "build/",
  "/dist",
  "a/*",
  "!a/ab",
  "**/deep/z",
  "*",
  "!*/",
  "!a",
  "B",
  "a.txt",
  "é*",
  "!build",
  "deep/**",
  ".gitignore",
];

/** A generated work tree: what `git update-index --index-info` is to read, and names to ask `folders` for. */
export interface UntrackedTree {
  index: string;
  names: string[];
}

/** Each seed's own sequence of numbers below `n`. */
export function numbers(seed: number): (n: number) => number {
  let state = Math.imul(seed + 1, 0x9e3779b1) | 0;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/**
 * Fills the work tree `top` (its .git made) with a tree mixing what git's walk tells apart: rules at every depth, over
 * tracked files too, nested repositories and what only looks like one, gitlinks, empty folders, symlinks, entries gone
 * from disk or of another kind there, and names spelled in another case in the index.
 */
export function fillTree(top: string, seed: number): UntrackedTree {
  const pick = numbers(seed);
  const entries = new Map<string, string>();
  const names: string[] = [];
  const track = (name: string, mode: string) => entries.set(name.normalize("NFC"), mode);
  const attempt = (make: () => void): boolean => {
    try {
      make();
      return true;
    } catch {
      return false; // another case of a name there
    }
  };

  const repository = (dir: string, kind: number): void => {
    const git = join(dir, ".git");
    if (kind === 0) {
      mkdirSync(git); // empty: no repository
    } else if (kind === 1) {
      writeFileSync(git, "not a gitdir line\n");
    } else if (kind === 2) {
      writeFileSync(git, "gitdir: nowhere\n");
    } else if (kind === 3) {
      writeFileSync(git, `gitdir: ${join(top, ".git")}\n`);
    } else {
      mkdirSync(join(git, "objects"), { recursive: true });
      mkdirSync(join(git, "refs"));
      writeFileSync(join(git, "HEAD"), ["ref: refs/heads/x\n", `${OID}\n`, "garbage\n"][kind % 3]!);
    }
  };

  const fill = (rel: string, depth: number): void => {
    const dir = join(top, rel);
    if (pick(3) === 0 || depth === 0) {
      const rules = Array.from({ length: 1 + pick(3) }, () => RULES[pick(RULES.length)]);
      writeFileSync(join(dir, ".gitignore"), `${rules.join("\n")}\n`);
    }
    for (let i = pick(6); i > 0; --i) {
      const name = rel + FILES[pick(FILES.length)]!;
      names.push(name);
      const how = pick(12);
      if (how === 0) {
        attempt(() => symlinkSync(["a", "nowhere", "."][pick(3)]!, join(top, name)));
      } else if (how !== 1) {
        attempt(() => writeFileSync(join(top, name), ""));
      }
      if (how < 5) {
        track(how === 2 ? name.toUpperCase() : name, "100644"); // how 1: gone from disk
      }
    }
    for (let i = depth > 3 ? 0 : 1 + pick(4); i > 0; --i) {
      const name = rel + FOLDERS[pick(FOLDERS.length)]!;
      if (!attempt(() => mkdirSync(join(top, name)))) {
        continue;
      }
      names.push(name);
      const how = pick(14);
      if (how === 0) {
        continue; // empty
      }
      if (how < 4) {
        repository(join(top, name), pick(7));
      }
      if (how === 4) {
        track(name, "160000");
      } else if (how === 5) {
        track(name, "100644"); // a file in the index
      }
      fill(`${name}/`, depth + 1);
    }
  };
  fill("", 0);
  return { index: Array.from(entries, ([name, mode]) => `${mode} ${OID}\t${name}\0`).join(""), names };
}

/** Copies the empty work tree `template` to `top`, its rules outside the tree and its config those of `seed`. */
export function emptyTree(template: string, top: string, seed: number, config: string): void {
  cpSync(template, top, { recursive: true });
  writeFileSync(join(top, ".git", "info", "exclude"), seed % 3 === 0 ? "ab\n" : "");
  writeFileSync(join(top, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${config}`);
}
