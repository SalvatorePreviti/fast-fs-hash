/** git for the rows of a test that change a repository: each command runs once for every run on this machine. Known by
 *  all git reads there, what it wrote is written again wherever it is asked of the same files. */

import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { afterEach } from "vite-plus/test";

import { KeptFixtures } from "./_kept";
import type { Env, GitEnd, GitRun } from "./_run-git";
import { askGitSync, runGit } from "./_run-git";
import { TMP_ROOTS } from "./_tmp-root";

/** A file, a link or a folder of what git may read. */
interface Entry {
  readonly mode: number;
  /** A file's bytes or where a link leads, as latin1; null for a folder and for a file closed to this process. */
  readonly text: string | null;
  readonly isLink: boolean;
  readonly isFolder: boolean;
  /** Another where git wrote the file, though it holds the same. */
  readonly written: string;
  readonly mtimeNs: bigint;
}

type Tree = ReadonlyMap<string, Entry>;

/** What git did to one path. */
interface Change {
  readonly path: string;
  /** Null: removed. */
  readonly mode: number | null;
  readonly text: string | null;
  /** `replace`: by a rename, as git does in its own folder; `make`: anew, as a checkout does; `append`: `text` is what
   *  a log grew by. */
  readonly how: "folder" | "link" | "replace" | "make" | "rewrite" | "append";
}

interface Replay {
  readonly code: number;
  readonly out: string;
  readonly said: string;
  readonly changes: readonly Change[];
}

const DAY = 86_400_000;
const POSIX_ROOTS = TMP_ROOTS.replaceAll("\\", "/");
/** A path in the folders of the tests, as far as the repository or file that lies in a test's own folder. */
const PLACE = new RegExp(
  `${POSIX_ROOTS.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}/(?:[^/\\s"':]+-${process.pid}/)?[^/\\s"':]+`,
  "g",
);

const posix = (path: string): string => path.replaceAll("\\", "/");

function treeOf(root: string): Tree {
  const tree = new Map<string, Entry>();
  const names = [""];
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    const path = root + name;
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) {
      continue;
    }
    const isFolder = stat.isDirectory();
    const isLink = stat.isSymbolicLink();
    let text: string | null = null;
    try {
      if (isFolder) {
        names.push(...readdirSync(path).map((child) => `${name}/${child}`));
      } else {
        text = isLink ? readlinkSync(path) : readFileSync(path, "latin1");
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EACCES")) {
        throw error;
      }
    }
    const { mtimeNs, ino } = stat;
    tree.set(name, { mode: Number(stat.mode) & 0o7777, text, isLink, isFolder, written: `${ino} ${mtimeNs}`, mtimeNs });
  }
  return tree;
}

/** The repositories and files a command may read: those `texts` name, and those the files of these name. */
function placesOf(texts: readonly string[]): Map<string, Tree> {
  const places = new Map<string, Tree>();
  const look = (text: string): void => {
    for (const [place] of text.matchAll(PLACE)) {
      if (places.has(place)) {
        continue;
      }
      const tree = treeOf(place);
      places.set(place, tree);
      for (const { text } of tree.values()) {
        if (text?.includes(POSIX_ROOTS)) {
          look(text);
        }
      }
    }
  };
  texts.forEach((text) => look(posix(text)));
  return places;
}

/** `text` with a name for each place that every run gives it, and back. */
function namesOf(places: Iterable<string>) {
  // The longest first: the name of one may start another's
  const names = Array.from(places, (place, i): [string, string] => [place, `<place ${i}>`]).sort(
    ([a], [b]) => b.length - a.length,
  );
  return {
    asKept: (text: string) => names.reduce((now, [place, name]) => now.replaceAll(place, name), text),
    asHere: (text: string) => names.reduce((now, [place, name]) => now.replaceAll(name, place), text),
  };
}

/** Whether `path` lies in a folder of git's own: none of its files is seen half written. */
function isGits(path: string, trees: readonly Tree[]): boolean {
  if (/\/\.git(\/|$)/.test(path)) {
    return true;
  }
  return trees.some((tree) => {
    for (let dir = dirname(path); dir.length > 1; dir = dirname(dir)) {
      if (tree.has(`${dir}/HEAD`) && tree.has(`${dir}/objects`)) {
        return true;
      }
    }
    return tree.has("/HEAD") && tree.has("/objects");
  });
}

function changesOf(place: string, was: Tree, now: Tree): Change[] {
  const made: [mtimeNs: bigint, Change][] = [];
  for (const [name, entry] of now) {
    const before = was.get(name);
    const { mode, text, isLink, isFolder, mtimeNs } = entry;
    const path = place + name;
    if (isFolder) {
      if (!before?.isFolder) {
        made.push([-1n, { path, mode, text, how: "folder" }]); // before what lies in it: a parent is read first
      }
      continue;
    }
    const isSame = before?.text === text && before.mode === mode && before.isLink === isLink;
    // An object git found there is only dated anew
    if (isSame && (before.written === entry.written || /\/objects\//.test(name))) {
      continue;
    }
    if (isLink) {
      made.push([mtimeNs, { path, mode, text, how: "link" }]);
    } else if (before === undefined || before.written.split(" ")[0] !== entry.written.split(" ")[0]) {
      made.push([mtimeNs, { path, mode, text, how: isGits(name, [now]) ? "replace" : "make" }]);
    } else if (before.text !== null && before.text !== "" && !isSame && text?.startsWith(before.text)) {
      made.push([mtimeNs, { path, mode, text: text.slice(before.text.length), how: "append" }]);
    } else {
      made.push([mtimeNs, { path, mode, text, how: "rewrite" }]);
    }
  }
  const gone = [...was.keys()]
    .filter((name) => !now.has(name) && (name === "" || now.has(dirname(name) === "/" ? "" : dirname(name))))
    .map((name): Change => ({ path: place + name, mode: null, text: null, how: "make" }));
  // In git's order, as far as their times tell it: the objects before what names them
  made.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [...made.map(([, change]) => change), ...gone];
}

function put({ path, mode, text, how }: Change): void {
  if (mode === null) {
    rmSync(path, { recursive: true, force: true });
    return;
  }
  if (how === "folder") {
    rmSync(path, { force: true });
    mkdirSync(path, { mode });
    return;
  }
  if (how === "link") {
    rmSync(path, { recursive: true, force: true });
    symlinkSync(text!, path);
    return;
  }
  if (how === "append") {
    appendFileSync(path, text!, "latin1");
    return;
  }
  if (how === "make") {
    rmSync(path, { recursive: true, force: true });
  }
  const to = how === "replace" ? `${path}.lock` : path;
  writeFileSync(to, text!, { encoding: "latin1", mode });
  if (Number(lstatSync(to).mode & 0o7777) !== mode) {
    chmodSync(to, mode);
  }
  if (how === "replace") {
    renameSync(to, path);
  }
}

// Of this file, not of a test's: what is kept goes by all that git reads, whoever asks
const fixtures = new KeptFixtures(import.meta.filename);
afterEach(() => fixtures.check());

/** What `act` gives, a git started in `cwd` as `args`, `env` and `input` say, and what it writes. */
function replayed(
  cwd: string,
  args: readonly string[],
  { env = process.env, input }: GitRun,
  act: () => GitEnd,
): GitEnd {
  const own = Object.entries(env)
    .filter(([name, value]) => value !== process.env[name])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const texts = [cwd, ...args, ...own.map(([, value]) => value ?? ""), input?.toString("latin1") ?? ""];
  const places = placesOf(texts);
  const { asKept, asHere } = namesOf(places.keys());
  const trees = Array.from(places, ([place, tree]) => [
    place,
    [...tree]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, { mode, text, mtimeNs }]) => {
        const mtime = Number(mtimeNs / 1_000_000n);
        // A time a test set, by which git may tell whether a file changed
        return [name, mode, text, Math.abs(Date.now() - mtime) > DAY ? mtime : ""];
      }),
  ]);
  const key = asKept(JSON.stringify([posix(cwd), args.map(posix), own, texts.at(-1), trees]));
  let end: GitEnd | undefined;
  const replay = fixtures.take(key, true, (): Replay => {
    end = act();
    const changes = Array.from(places, ([place, was]) => changesOf(place, was, treeOf(place))).flat();
    for (const { text } of changes) {
      for (const [place] of (text ?? "").matchAll(PLACE)) {
        if (!places.has(place)) {
          throw new Error(`git ${args.join(" ")} in ${cwd} wrote of ${place}, which it was not told of`);
        }
      }
    }
    return {
      code: end.code,
      out: asKept(end.out.toString("latin1")),
      said: asKept(end.said),
      changes: changes.map((change) => ({
        ...change,
        path: asKept(change.path),
        text: change.text === null ? null : asKept(change.text),
      })),
    };
  });
  if (end !== undefined) {
    return end;
  }
  for (const change of replay.changes) {
    put({ ...change, path: asHere(change.path), text: change.text === null ? null : asHere(change.text) });
  }
  return { code: replay.code, out: Buffer.from(asHere(replay.out), "latin1"), said: asHere(replay.said) };
}

/** {@link runGit}, by what it did before where all it reads is as it was then. */
export const replayGit = (cwd: string, args: readonly string[], run: GitRun = {}): Buffer =>
  replayed(cwd, args, run, () => ({ code: 0, out: runGit(cwd, args, run), said: "" })).out;

/** {@link askGitSync}, by what it said before where all it reads is as it was then. */
export const replayAskGit = (cwd: string, args: readonly string[], env?: Env): GitEnd =>
  replayed(cwd, ["ask", ...args], { env }, () => askGitSync(cwd, args, { env }));
