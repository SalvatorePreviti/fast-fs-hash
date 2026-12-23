/** Fixtures that are only read: each built once for every run on this machine, then read in place by them all. */

import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterEach, TestRunner } from "vite-plus/test";

import { GIT_VERSION } from "./_git-version";
import { ownIndex } from "./_index-stats";
import { alone } from "./_lock";
import type { GitEnd } from "./_run-git";
import { gitProgram } from "./_run-git";
import { KEPT, TMP_ROOTS, tmpRoot } from "./_tmp-root";

/** `time` and `changed`: a folder's, null for what is none. No call puts `changed` back. */
type Entry = readonly [name: string, state: string, time: number | null, changed: number | null];

/** What was below `root` at the time `at`. */
interface Listed {
  readonly root: string;
  readonly at: number;
  readonly entries: readonly Entry[];
}

/** Its root is its own, never another's: what git wrote in it may name it. */
interface Fixture<T = unknown> extends Listed {
  readonly value: T;
}

const sha = (parts: readonly (string | Buffer)[]): string => {
  const hash = createHash("sha256");
  parts.forEach((part) => hash.update(part).update("\0"));
  return hash.digest("hex").slice(0, 20);
};

/** What git dates anew where it changes nothing: the folder of the objects, by one of its own there while it runs, an
 *  object it would write but finds there, as the trees of a sparse index, and a shared index it reads. */
const DATED = /(^|[\\/])(objects([\\/].*)?|sharedindex\.[0-9a-f]+)$/;

/** What the file or folder `name` below `root` is, by what changes with it: a folder's time tells a file made there and
 *  removed. Throws where it is gone. */
function entryOf(root: string, name: string): Entry {
  let stat: Stats;
  try {
    stat = lstatSync(join(root, name));
  } catch (e) {
    // A name that is no UTF-8 was listed with U+FFFD in it, and no string asks for that one
    if (!(e instanceof Error && "code" in e && (e.code === "EACCES" || name.includes(String.fromCharCode(0xfffd))))) {
      throw e;
    }
    return [name, "in a folder that tells its names alone", null, null];
  }
  const isFolder = stat.isDirectory();
  const time = DATED.test(name) ? "" : stat.mtimeMs;
  const state = `${stat.mode} ${isFolder ? "" : stat.size} ${time}`;
  return isFolder ? [name, state, stat.mtimeMs, stat.ctimeMs] : [name, state, null, null];
}

/** The names in the folder `path`, none of one a fixture closed. */
function namesIn(path: string): string[] {
  try {
    return readdirSync(path).filter((child) => !child.startsWith("tmp_objdir-"));
  } catch {
    return [];
  }
}

/** All below `root`, itself too. */
function listed(root: string): Listed {
  const at = Date.now();
  const entries: Entry[] = [];
  const names = [""]; // by a list, as folders may be nested deeper than the stack
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    const entry = entryOf(root, name);
    entries.push(entry);
    if (entry[2] !== null) {
      names.push(...namesIn(join(root, name)).map((child) => join(name, child)));
    }
  }
  return { root, at, entries };
}

/** What the names of a copy start with, and where. */
const namesOfCopy = (copy: string): string[] =>
  readdirSync(dirname(copy)).filter((name) => name.startsWith(basename(copy)));

/** {@link listed} of all whose names start with `copy`. */
function listedCopy(copy: string): Listed {
  const [root, at] = [dirname(copy), Date.now()];
  const entries = namesOfCopy(copy).flatMap((name) =>
    listed(join(root, name)).entries.map(([of, ...rest]): Entry => [join(name, of), ...rest]),
  );
  return { root, at, entries };
}

/** A folder changed this near to when it was listed may have changed again at the same time by the volume's clock. */
const TICK = 50;

/** The first entry that is not as it was listed, null for none. A folder is listed again, at 20 times the cost of a
 *  look at an entry, only where its time does not tell that it holds the same names. */
function changeOf({ root, at, entries }: Listed): string | null {
  const names = new Set(entries.map(([name]) => name));
  for (const [name, was, time, changed] of entries) {
    const path = join(root, name);
    let now: Entry;
    try {
      now = entryOf(root, name);
    } catch {
      return `${path}: ${was} -> gone`;
    }
    if (now[1] !== was) {
      return `${path}: ${was} -> ${now[1]}`;
    }
    if (time !== null && (now[2] !== time || now[3] !== changed || time > at - TICK)) {
      const added = namesIn(path).find((child) => !names.has(join(name, child)));
      if (added !== undefined) {
        return `${join(path, added)}: new`;
      }
    }
  }
  return null;
}

let building: string | undefined;

const STORE = `${KEPT.replaceAll("\\", "/")}/`;

/** By what a copy's names start with. */
type Asked = Map<string, { readonly was: Listed; readonly answers: Answers }>;

/** The fixture each copy is of, by what the copy's names start with. */
const copies = new Map<string, { readonly root: string; readonly place: string }>();

/** What {@link KeptFixtures.keepAnswers} asks now: of each copy asked, what it held before and what git says in it. */
let state: Asked | undefined;
let stateName = "";

const copyOf = (path: string): string | undefined => [...copies.keys()].find((to) => path.startsWith(to));

/** Whether `path` is where nothing may write: in a kept fixture, or a copy whose answers are kept now. */
export const isKept = (path: string): boolean =>
  path.startsWith(STORE) || (state !== undefined && copyOf(path) !== undefined);

/** Where a fixture is made: the folder of the one being built, else `dir`. */
export const madeIn = (dir: string): string => building ?? dir;

/** What git said in a fixture, or in one state of its copies, by the question: the one does not change, so nor does the
 *  other. A file beside the fixture keeps it. */
export class Answers {
  readonly #path: string;
  /** Each end's stdout as latin1. */
  readonly #ends: Map<string, readonly [code: number, out: string, said: string]>;
  readonly #root: string;
  readonly #copy: string;
  #isNew = false;

  /** `copy`: what the names of the copy start with, its fixture's folder standing for it in what is kept. */
  public constructor(root: string, name = "", copy = `${root}/`) {
    this.#path = `${root}${name}.answers`;
    this.#ends = new Map(existsSync(this.#path) ? JSON.parse(readFileSync(this.#path, "utf8")) : []);
    this.#root = `${root}/`;
    this.#copy = copy;
  }

  /** `text` as every run has it. */
  public asKept(text: string): string {
    return text.replaceAll(this.#copy, this.#root);
  }

  #asHere(text: string): string {
    return text.replaceAll(this.#root, this.#copy);
  }

  public get(key: string): GitEnd | undefined {
    const end = this.#ends.get(key);
    return end && { code: end[0], out: Buffer.from(this.#asHere(end[1]), "latin1"), said: this.#asHere(end[2]) };
  }

  public set(key: string, { code, out, said }: GitEnd): void {
    this.#ends.set(key, [code, this.asKept(out.toString("latin1")), this.asKept(said)]);
    this.#isNew = true;
  }

  public save(): void {
    if (this.#isNew) {
      const path = `${this.#path}.${process.pid}`;
      writeFileSync(path, JSON.stringify([...this.#ends]));
      renameSync(path, this.#path);
    }
  }
}

/** Copies the file, link or folder `from`, its mode and its times too, by Node alone: what the code under test made of
 *  a fixture, a fault in it too, would be kept for every other version of that code. */
function copyTree(from: string, to: string): void {
  const stat = lstatSync(from, { bigint: true });
  if (stat.isDirectory()) {
    mkdirSync(to);
    for (const name of readdirSync(from)) {
      copyTree(`${from}/${name}`, `${to}/${name}`);
    }
    chmodSync(to, Number(stat.mode) & 0o7777);
  } else if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to);
  } else {
    copyFileSync(from, to, constants.COPYFILE_FICLONE);
  }
  if (lstatSync(to, { bigint: true }).mtimeNs !== stat.mtimeNs) {
    lutimesSync(to, Number(stat.atimeNs) / 1e9, Number(stat.mtimeNs) / 1e9); // a clone has it to the nanosecond
  }
}

/** Copies all in the folder `from` to where `to` takes the place of its path and "/": the index of a repository is told
 *  the files are its own, and a file that names `from` names the copy. */
function copyAll(from: string, to: string): void {
  const moved = (text: string) => text.replaceAll(`${from}/`, to);
  for (const name of readdirSync(from)) {
    copyTree(`${from}/${name}`, to + name);
  }
  for (const [name] of listed(from).entries) {
    const path = `${from}/${name.replaceAll("\\", "/")}`;
    const text = textOf(path).toString("latin1");
    if (text.includes(`${from}/`)) {
      writeFileSync(moved(path), moved(text), "latin1");
    } else if (path.endsWith("/.git/index")) {
      ownIndex(dirname(dirname(path)), moved(dirname(dirname(path))));
    } else if (lstatSync(path).isSymbolicLink() && readlinkSync(path).includes(from)) {
      throw new Error(`A link of a fixture to copy names its folder: ${path}`);
    }
  }
}

const CHECKOUT = resolve(import.meta.dirname, "../..");
const PRODUCT = join(CHECKOUT, "packages") + sep;
/** The checkout's path as a whole one or the start of one, in a text or in a file's bytes as latin1. */
const NAMES_CHECKOUT = new RegExp(
  `(?<![\\w.-])${Buffer.from(CHECKOUT)
    .toString("latin1")
    .replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}(?![\\w.-])`,
  "g",
);

/** The file `path` and all it reaches by its relative imports, but for the product: what a build may be made by. */
function sourcesOf(path: string): Set<string> {
  const sources = new Set([path]);
  for (const source of sources) {
    const text = readFileSync(source, "utf8");
    for (const [, name] of text.matchAll(/(?:^(?:import|export|\} from)\b[^"'\n]*|\bimport\()["'](\.[^"']+)["']/gm)) {
      const at = resolve(dirname(source), name!);
      const found = [at, `${at}.ts`].find((each) => existsSync(each));
      if (at.startsWith(PRODUCT)) {
        continue; // no build may call it: see #built
      }
      if (found === undefined) {
        throw new Error(`No file a kept fixture may be made by: ${name} of ${source}`);
      }
      sources.add(found); // read in its turn, as a set gives what is added
    }
  }
  return sources;
}

/** How a row starts, as the formatter lays it out. */
const ROW = /^( *)(?:it|test)\b[.(]/;

/** The first and the last line of each row of a test file: it ends at the next line as far in that ends a statement.
 *  One whose end is not found is none, and its text then what no row holds. */
export function rowsOf(lines: readonly string[]): (readonly [first: number, last: number])[] {
  const rows: (readonly [number, number])[] = [];
  for (let first = 0; first < lines.length; ++first) {
    const indent = ROW.exec(lines[first]!)?.[1];
    if (indent !== undefined) {
      const isLast = (line: string) => line.startsWith(indent) && line[indent.length] !== " " && line.endsWith(";");
      const last = lines.findIndex((line, i) => i >= first && isLast(line));
      if (last >= 0) {
        rows.push([first, last]);
        first = last;
      }
    }
  }
  return rows;
}

/** The lines of the test file `name` that run now, from the innermost call. */
function runningLines(name: string): number[] {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 200;
  const stack = new Error().stack!;
  Error.stackTraceLimit = limit;
  // After the name, the share of the rows a file is listed by
  return stack.split("\n").flatMap((frame) => {
    const at = frame.lastIndexOf(name);
    const line = at < 0 ? null : /^(?:(?:\?|%3F)[^:]*)?:(\d+):\d+\)?$/i.exec(frame.slice(at + name.length));
    return line === null ? [] : [Number(line[1]) - 1];
  });
}

/** What a build may see of this process and machine beside the sources, on which what git makes and says may hang. */
export const surroundings = (): string =>
  JSON.stringify([
    GIT_VERSION,
    gitProgram(),
    process.umask(),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    Object.entries(process.env)
      .filter(([name]) => name.startsWith("GIT_"))
      .map(([name, value]) => [name, value?.replace(NAMES_CHECKOUT, "")]) // no fixture names it: see #built
      .sort(([a], [b]) => (a! < b! ? -1 : 1)),
  ]);

const methodsOf = (prototype: object) =>
  Object.entries(Object.getOwnPropertyDescriptors(prototype))
    .filter(([name, { value }]) => name !== "constructor" && typeof value === "function")
    .map(([name, method]) => ({ prototype, name, method }));

/** What no build may call, as no fixture is known by its text. */
const REFUSED = methodsOf(GitRepository.prototype);
const ASKING = new Set<string>();

/** Leaves the helper `file` out of what a fixture is known by, as it only asks: no build may call the methods of its
 *  `prototype`, and a function it exports calls {@link refuseInBuild}. */
export function asksAlone(file: string, prototype: object): void {
  ASKING.add(file);
  REFUSED.push(...methodsOf(prototype));
}

export function refuseInBuild(name: string): void {
  if (building !== undefined) {
    throw new Error(`A kept fixture's build calls ${name}`);
  }
}

/** Runs `build` with none of {@link REFUSED} to call: a fixture that code had a part in would outlive that code. */
function withoutAsking<T>(build: () => T): T {
  for (const { prototype, name, method } of REFUSED) {
    const value = () => refuseInBuild(`${prototype.constructor.name}.${name}`);
    Object.defineProperty(prototype, name, { ...method, value });
  }
  try {
    return build();
  } finally {
    REFUSED.forEach(({ prototype, name, method }) => Object.defineProperty(prototype, name, method));
  }
}

/** The fixtures of the test file `file`, its `import.meta.filename`. Each is known by the text of that file, for one a
 *  single row reads less the text of the other rows, and of the helpers the file reaches by its imports but for those
 *  that {@link asksAlone}, by {@link surroundings}, so what made it is always what would make it now, in whatever
 *  checkout. */
export class KeptFixtures {
  readonly #set: string;
  readonly #name: string;
  readonly #text: string;
  /** Of each row that ran, by its id: the text its own fixtures are known by. */
  readonly #texts = new Map<string, string>();
  /** The folder of `file`'s own rows. */
  readonly #own: string;
  /** Each whose rows may still read it, by its record: a row's own until the row ends. */
  readonly #used = new Map<string, { readonly fixture: Fixture; readonly isShared: boolean }>();

  readonly #answers = new Map<string, Answers>();

  public constructor(file: string, store = KEPT) {
    const source = file.replace(/\?.*$/, "");
    const sources = new Set([...sourcesOf(source), ...sourcesOf(import.meta.filename)]);
    this.#own = tmpRoot(basename(source, ".test.ts"));
    this.#name = basename(source);
    this.#text = readFileSync(source, "utf8");
    [source, ...ASKING].forEach((path) => sources.delete(path));
    this.#set = join(
      store,
      sha([surroundings(), this.#name, ...Array.from(sources, (path) => readFileSync(path))]),
    ).replaceAll("\\", "/");
    mkdirSync(this.#set, { recursive: true });
    utimesSync(this.#set, new Date(), new Date()); // _reap-tmp.ts removes one unused for two hours
  }

  /** What `build` made for `name`, now or in an earlier run: it makes its files below {@link madeIn}, and gives plain
   *  data. One no row but the present one reads is not `isShared`. */
  public take<T>(name: string, isShared: boolean, build: () => T): T {
    if (building !== undefined) {
      return build(); // a part of the one being built
    }
    // Any row may have built a shared one
    const record = join(this.#set, `${sha([isShared ? this.#text : this.#textNow(), name])}.json`);
    // Built by the first of the processes that share it. It holds no other's lock then: one a build takes is a part of
    // it, and one it starts from was taken before
    const made = () => whole<T>(record) ?? this.#built(record, build);
    const fixture = whole<T>(record) ?? (isShared ? alone(`${record}.lock`, made) : made());
    utimesSync(record, new Date(), new Date()); // _reap-tmp.ts removes one unused for two hours
    this.#used.set(record, { fixture, isShared });
    return fixture.value;
  }

  /** {@link take} of what `change` makes of a copy of `was`, itself what one gave: the next state of a row. */
  public next<T, U>(name: string, was: T, change: (now: T) => U): U {
    if (building !== undefined) {
      return change(was);
    }
    return this.take(name, false, () => change(this.copy(was, `${madeIn("")}/`)));
  }

  /** `was`, what {@link take} gave, naming a copy of its fixture, whose names start with `to`; `place` tells it from
   *  the other copies of a row. */
  public copy<T>(was: T, to: string, place = ""): T {
    const text = JSON.stringify(was);
    const root = this.#rootIn(text);
    if (root === undefined) {
      throw new Error(`In no kept fixture: ${text}`);
    }
    copyAll(root, to);
    if (building === undefined) {
      copies.set(to, { root, place });
    }
    return JSON.parse(text.replaceAll(`${root}/`, to));
  }

  /** What git said in the fixture the folder `cwd` is in, or in the copy {@link keepAnswers} asks in, in this run and
   *  earlier ones; undefined outside of one. Those of each `row` are in a file of their own, as rows of one shared
   *  fixture run in several processes at once. */
  public answers(cwd: string, row = ""): Answers | undefined {
    if (building !== undefined) {
      return undefined;
    }
    const copy = state && copyOf(cwd);
    if (state !== undefined && copy !== undefined) {
      let asked = state.get(copy);
      if (asked === undefined) {
        // Two copies of one fixture are told apart by which is made, and which asked, first
        const { root, place } = copies.get(copy)!;
        const name = `.${sha([stateName, String(state.size), place])}`;
        asked = {
          was: listedCopy(copy),
          answers: new Answers(root, name, copy),
        };
        state.set(copy, asked);
      }
      return asked.answers;
    }
    const root = this.#rootIn(`${cwd}/`);
    if (root === undefined) {
      return undefined;
    }
    const name = row && `.${sha([row])}`;
    const answers = this.#answers.get(root + name) ?? new Answers(root, name);
    this.#answers.set(root + name, answers);
    return answers;
  }

  /** What `ask` gives, what git says in it of a copy being kept under `name`: the copy is as every run has it there,
   *  and `ask` changes nothing in it. */
  public async keepAnswers<T>(name: string, ask: () => Promise<T>): Promise<T> {
    if (state !== undefined) {
      throw new Error("One keepAnswers in another");
    }
    const asked: Asked = new Map();
    state = asked;
    stateName = name;
    let given: T;
    try {
      given = await ask();
    } finally {
      state = undefined;
    }
    for (const [copy, { was, answers }] of asked) {
      const added = namesOfCopy(copy).find((name) => !was.entries.some(([is]) => is === name));
      const change = changeOf(was) ?? added ?? null;
      if (change !== null) {
        throw new Error(`A copy was changed while git's answers in it were kept: ${change}`);
      }
      answers.save();
    }
    return given;
  }

  /** The file's text less the rows that do not run now; all of it where none is seen to, as in a hook. */
  #textNow(): string {
    const id = TestRunner.getCurrentTest()?.id ?? "";
    let text = this.#texts.get(id);
    if (text === undefined) {
      const lines = this.#text.split("\n");
      const rows = rowsOf(lines);
      const running = runningLines(this.#name);
      const own = rows.find(([first, last]) => running.some((line) => first <= line && line <= last));
      const others = own === undefined ? [] : rows.filter((row) => row !== own);
      text = lines.filter((_, i) => !others.some(([first, last]) => first <= i && i <= last)).join("\n");
      this.#texts.set(id, text);
    }
    return text;
  }

  /** The folder of the fixture `text` names. */
  #rootIn(text: string): string | undefined {
    const start = text.indexOf(`${this.#set}/`);
    const name = start < 0 ? undefined : /^[0-9a-f]+(?=\/)/.exec(text.slice(start + this.#set.length + 1))?.[0];
    return name === undefined ? undefined : `${this.#set}/${name}`;
  }

  /** Throws where one in use is not as it was built, which is built anew at its next use. */
  public check(): void {
    const changes: string[] = [];
    for (const [record, { fixture, isShared }] of this.#used) {
      const change = changeOf(fixture);
      if (change !== null || !isShared) {
        this.#used.delete(record);
      }
      if (change !== null) {
        rmSync(record, { force: true });
        changes.push(change);
      }
    }
    if (changes.length > 0) {
      this.#answers.clear();
      throw new Error(`A kept fixture was changed, by this row or one beside it: ${changes.join("\n")}`);
    }
    this.#answers.forEach((answers) => answers.save());
    this.#answers.clear();
  }

  #built<T>(record: string, build: () => T): Fixture<T> {
    // No "-" in its name, as the search for a folder of this process would take it for one
    const root = join(this.#set, randomUUID().replaceAll("-", "").slice(0, 12)).replaceAll("\\", "/");
    mkdirSync(root);
    const kept = `${root}.kept`; // by which _reap-tmp.ts finds the folder, of a build that failed too
    writeFileSync(kept, "");
    const before = existsSync(this.#own) ? listed(this.#own) : null;
    building = root;
    let value: T;
    try {
      value = withoutAsking(build);
    } finally {
      building = undefined;
    }
    const beside = before === null ? existsSync(this.#own) && this.#own : changeOf(before);
    if (beside) {
      throw new Error(`A kept fixture's build wrote beside it, as no later run would: ${beside}`);
    }
    const fixture = { ...listed(root), value };
    const text = JSON.stringify(fixture);
    // -<pid>/, in the path of each folder of this process alone
    const own = `${tmpRoot("").slice(TMP_ROOTS.length + 1)}/`;
    const texts = [text, ...fixture.entries.map(([name]) => textOf(join(root, name)))];
    if (texts.some((each) => each.includes(own))) {
      throw new Error(`A kept fixture names a folder of this process, *${own}: ${root}`);
    }
    const path = process.env["PATH"];
    if (path && text.includes(JSON.stringify(path))) {
      throw new Error(`The record of a kept fixture holds the environment of this process: ${root}`);
    }
    if (texts.some((each) => each.toString("latin1").search(NAMES_CHECKOUT) >= 0)) {
      throw new Error(`A kept fixture names this checkout, as no other's would: ${root}`);
    }
    writeFileSync(kept, text);
    try {
      linkSync(kept, record); // one file, so that a use of the record is one of the folder
      return fixture;
    } catch {
      // Another process built it meanwhile: the first one's stays, as what git said is kept beside it
      const first = whole<T>(record);
      if (first === null) {
        linkSync(kept, `${root}.new`);
        renameSync(`${root}.new`, record);
      }
      return first ?? fixture;
    }
  }
}

/** Past a day git writes to the folder of a linked work tree again, by the time of this file. */
const LINKED = /(^|[\\/])worktrees[\\/][^\\/]+[\\/]gitdir$/;
const HALF_DAY = 43_200_000;

const isAged = ([name, state]: Entry): boolean =>
  LINKED.test(name) && Date.now() - Number(state.slice(state.lastIndexOf(" "))) > HALF_DAY;

/** The fixture of `record`, null where none is there as it was built, as the system's cleaner takes old files, or git
 *  may soon write to it. */
function whole<T>(record: string): Fixture<T> | null {
  let text: string;
  try {
    text = readFileSync(record, "utf8");
  } catch {
    return null;
  }
  const fixture: Fixture<T> = JSON.parse(text);
  return changeOf(fixture) === null && !fixture.entries.some(isAged) ? fixture : null;
}

/** What the file `path` holds, nothing of what is none or cannot be read. */
function textOf(path: string): Buffer {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : Buffer.alloc(0);
  } catch {
    return Buffer.alloc(0);
  }
}

/** {@link KeptFixtures} for the rows of `file`, one that changes a fixture failing. `kept`: for the row that runs.
 *  `next`: its next state; `nextOf`: with what the change gives. `shared`: for more rows, by its name in the file.
 *  `copied`: a copy for a row to change; `keepAnswers`: asks git but once of what each run makes of one. */
export function keeper(file: string) {
  const fixtures = new KeptFixtures(file);
  const own = tmpRoot(basename(file.replace(/\?.*$/, ""), ".test.ts")).replaceAll("\\", "/");
  const calls = new Map<string, number>();
  let made = 0;
  afterEach(() => fixtures.check());
  /** By its place in the file, which no other row has: a title may be another's too. */
  const rowNow = (): string => TestRunner.getCurrentTest()?.id.replace(/^-?\d+/, "") ?? "";
  const place = (): string => {
    const row = rowNow();
    const call = calls.get(row) ?? 0;
    calls.set(row, call + 1);
    return `${row} ${call}`;
  };
  return {
    kept: <T>(build: () => T): T => fixtures.take(place(), false, build),
    next: <T>(was: T, change: (now: T) => void): T =>
      fixtures.next(place(), was, (now) => {
        change(now);
        return now;
      }),
    nextOf: <T, U>(was: T, change: (now: T) => U): U => fixtures.next(place(), was, change),
    shared: <T>(name: string, build: () => T): T => fixtures.take(name, true, build),
    copied: <T>(was: T): T => fixtures.copy(was, `${own}/c${made++}-`, place()),
    keepAnswers: <T>(ask: () => Promise<T>): Promise<T> => fixtures.keepAnswers(place(), ask),
    answers: (cwd: string) => fixtures.answers(cwd, rowNow()),
  };
}
