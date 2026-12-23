/** Tests: the fixtures kept between runs, which no row may change (_kept.ts). */

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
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
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";

import dropGitEnv from "../_drop-git-env";
import { asksAlone, KeptFixtures, madeIn, refuseInBuild, rowsOf, surroundings } from "./_kept";
import { TMP_ROOTS, tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("kept");
const FILE = join(ROOT, "a.test.ts");
const STORE = join(TMP_ROOTS, `kept.${process.pid}`); // named as no fixture may name a folder
let builds = 0;

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(STORE, { recursive: true, force: true });
});

/** The path of a file "one", of the fixture "f", as a run of FILE takes it. */
const taken = (run: KeptFixtures, text = "one") =>
  run.take("f", false, () => {
    ++builds;
    const path = join(madeIn("none"), "file");
    writeFileSync(path, text);
    [path, dirname(path)].forEach((made) => utimesSync(made, 1e9, 1e9)); // a change shows whatever the clock's step
    return path;
  });

it("builds a fixture once for every run of one text of the test file, and again for another", () => {
  writeFileSync(FILE, "1");
  const path = taken(new KeptFixtures(FILE, STORE));
  expect(readFileSync(path, "utf8")).toBe("one");
  expect(basename(dirname(path))).toMatch(/^[0-9a-f]+$/);
  const set = join(STORE, String(path.slice(STORE.length + 1).split(/[\\/]/)[0]));
  utimesSync(set, 1, 1);
  expect(taken(new KeptFixtures(`${FILE}?rows=1of8`, STORE))).toBe(path);
  expect(lstatSync(set).mtimeMs).toBeGreaterThan(1000); // each use renews the time it is reaped by
  expect(builds).toBe(1);

  writeFileSync(FILE, "2");
  expect(readFileSync(taken(new KeptFixtures(FILE, STORE), "two"), "utf8")).toBe("two");
  expect(readFileSync(path, "utf8")).toBe("one");
  expect(builds).toBe(2);
});

it("builds a row's fixture again for another text of that row or of what no row holds, not of another row", async () => {
  /** A file of two rows, each a function by its title: what `one` and `two` take of a run. */
  const rowsIn = async (outside: string, one: string, two: string) => {
    const text = [
      `export const [rows, outside] = [new Map(), ${outside}];`,
      "const it = (title, row) => void rows.set(title, row);",
      'const from = (run, isShared, make) => run.take("of a row", isShared, make);',
      'it("one", async (run, make) => {',
      "  await 0;",
      `  return from(run, false, make) + "${one}".slice(9);`,
      "});",
      `it("two", (run, make) => from(run, true, make) + "${two}".slice(9));`,
      "",
    ].join("\n");
    writeFileSync(FILE, text);
    const url = `${pathToFileURL(FILE).href}?text=${encodeURIComponent(text)}`;
    const rows = (await import(/* @vite-ignore */ url)).rows;
    const make = () => {
      const path = join(madeIn(""), "file");
      writeFileSync(path, "");
      return path;
    };
    const paths: string[] = [];
    for (const row of ["one", "two"]) {
      paths.push(await rows.get(row)(new KeptFixtures(FILE, STORE), make));
    }
    return paths;
  };
  const [own, shared] = await rowsIn("1", "1", "1");
  expect(await rowsIn("1", "1", "1")).toEqual([own, shared]);
  const [besideChanged, sharedChanged] = await rowsIn("1", "1", "2");
  expect(besideChanged).toBe(own);
  expect(sharedChanged).not.toBe(shared); // any row may have built it
  expect((await rowsIn("1", "2", "1"))[0]).not.toBe(own);
  expect((await rowsIn("2", "1", "1"))[0]).not.toBe(own);
});

it("knows the row that runs by its lines, and takes one whose end it does not find for no row", () => {
  const lines = readFileSync(import.meta.filename, "utf8").split("\n");
  const line = Number(/kept\.test\.ts[^:]*:(\d+)/.exec(new Error().stack!)![1]) - 1; // as Vitest maps it
  const title = lines.findIndex((each) => each.startsWith('it("knows the row that runs by its lines'));
  const last = lines.indexOf("});", title);
  expect(rowsOf(lines).find(([from, to]) => from <= line && line <= to)).toEqual([title, last]);
  expect(
    rowsOf(['  it("a", () => {', "    b;", '  it.each([1])("c", () => {', "  });", 'test("d", () => e());', "it("]),
  ).toEqual([
    [0, 3],
    [4, 4],
  ]);
});

it.each<[string, (path: string) => void]>([
  ["written", (path) => writeFileSync(path, "One")],
  ["gone", (path) => rmSync(path)],
  ["of another mode", (path) => chmodSync(path, 0o444)],
  [
    "beside one made and removed",
    (path) => {
      writeFileSync(`${path}.lock`, "");
      rmSync(`${path}.lock`);
    },
  ],
])("fails the row that leaves a file %s, and builds the fixture anew", (_, change) => {
  writeFileSync(FILE, "3");
  const run = new KeptFixtures(FILE, STORE);
  const path = taken(run);
  run.check();
  taken(run);
  change(path);
  expect(() => run.check()).toThrow("A kept fixture was changed");
  expect(readFileSync(taken(run), "utf8")).toBe("one");
  run.check();
});

it("builds anew, in a later run, a fixture changed since it was recorded", () => {
  writeFileSync(FILE, "4");
  const path = taken(new KeptFixtures(FILE, STORE));
  writeFileSync(path, "One");
  const before = builds;
  expect(readFileSync(taken(new KeptFixtures(FILE, STORE)), "utf8")).toBe("one");
  expect(builds).toBe(before + 1);
});

it("builds anew a fixture with a file more, where the time of its folder tells none", () => {
  /** What a later run takes of one that got a file more: whether it is the one of before. */
  const isTaken = (name: string, folder: string, age: number, isTimeKept: boolean) => {
    const take = () =>
      new KeptFixtures(FILE, STORE).take(name, false, () => {
        const path = join(madeIn(""), folder);
        mkdirSync(path, { recursive: true });
        utimesSync(path, new Date(), new Date(Date.now() - age));
        return path;
      });
    const path = take();
    const { atime, mtime } = lstatSync(path);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // the volume's clock may step by 10 ms
    writeFileSync(join(path, "more"), "");
    if (isTimeKept) {
      utimesSync(path, atime, mtime);
    }
    return take() === path;
  };
  expect(isTaken("fresh", "folder", -10_000, true)).toBe(false); // changed no earlier than it was listed
  expect(isTaken("objects", "objects", 10_000, false)).toBe(false); // whose time alone is no change
  expect(isTaken("old", "folder", 10_000, true)).toBe(false); // whose time was put back
});

it("builds the next state on a copy of the one before, which a file in it that names its folder names too", () => {
  const states = (run: KeptFixtures) => {
    const first = run.take("state", false, () => {
      const file = join(madeIn(""), "file");
      writeFileSync(file, `${madeIn("")}/file`);
      return { file: file.replaceAll("\\", "/") };
    });
    const second = run.next("next", first, (now) => {
      ++builds;
      writeFileSync(join(dirname(now.file), "more"), "2");
      return now;
    });
    return [first.file, second.file];
  };
  const before = builds;
  const run = new KeptFixtures(FILE, STORE);
  const [first, second] = states(run);
  expect([readFileSync(first!, "utf8"), readFileSync(second!, "utf8")]).toEqual([first, second]);
  expect(readFileSync(join(dirname(second!), "more"), "utf8")).toBe("2");
  run.check(); // the first is as it was
  expect(states(new KeptFixtures(FILE, STORE))).toEqual([first, second]);
  expect(builds).toBe(before + 1);
});

it("keeps what git said in a fixture for the next run, and nothing of a folder in none", () => {
  const run = new KeptFixtures(FILE, STORE);
  const cwd = dirname(
    run.take("asked", false, () => {
      const file = join(madeIn(""), "file");
      writeFileSync(file, "1");
      return file;
    }),
  );
  const end = { code: 1, out: Buffer.from([0, 255, 10]), said: "no" };
  expect(run.answers(cwd)!.get("q")).toBeUndefined();
  run.answers(cwd)!.set("q", end);
  run.check();
  expect(new KeptFixtures(FILE, STORE).answers(cwd)!.get("q")).toEqual(end);
  expect(run.answers(ROOT)).toBeUndefined();
});

it("keeps what git said to each row apart, where two processes ask in one fixture at once", () => {
  const [run, beside] = [new KeptFixtures(FILE, STORE), new KeptFixtures(FILE, STORE)];
  const cwd = dirname(taken(run));
  const end = { code: 0, out: Buffer.from("1"), said: "" };
  run.answers(cwd, "one")!.set("q", end);
  beside.answers(cwd, "two")!.set("q", { ...end, code: 1 });
  run.check();
  beside.check();
  const later = new KeptFixtures(FILE, STORE);
  expect(["one", "two", "three"].map((row) => later.answers(cwd, row)!.get("q")?.code)).toEqual([0, 1, undefined]);
});

it("takes the fixture another process built while it built its own", () => {
  const make = (within: () => void) => (run: KeptFixtures) =>
    run.take("raced", true, () => {
      const file = join(madeIn(""), "file");
      writeFileSync(file, "1");
      within();
      return file;
    });
  const first = make(() => {})(new KeptFixtures(FILE, STORE));
  const set = dirname(dirname(first));
  const record = readdirSync(set)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(set, name))
    .find((path) => readFileSync(path, "utf8").includes(basename(dirname(first))))!;
  renameSync(record, `${record}.away`); // as before the other process was done
  const second = make(() => renameSync(`${record}.away`, record))(new KeptFixtures(FILE, STORE));
  expect(second).toBe(first);
  expect(make(() => {})(new KeptFixtures(FILE, STORE))).toBe(first);
});

/** The shared fixture `name` of FILE as one run takes it, and its record. */
const sharedIn = (name: string, build: () => void = () => {}) => {
  const file = new KeptFixtures(FILE, STORE).take(name, true, () => {
    ++builds;
    build();
    const path = join(madeIn(""), "file");
    writeFileSync(path, "1");
    return path;
  });
  const set = dirname(dirname(file));
  const names = readdirSync(set);
  const record = names
    .filter((each) => each.endsWith(".json"))
    .map((each) => join(set, each))
    .find((path) => readFileSync(path, "utf8").includes(basename(dirname(file))))!;
  return { file, record, locks: names.filter((each) => each.includes(".lock")) };
};

it("waits for the process that builds a shared fixture, and takes what that one built", async () => {
  const { file, record } = sharedIn("waited for");
  renameSync(record, `${record}.away`); // as before the other process was done
  const code = `
    import { renameSync } from "node:fs";
    import { alone } from ${JSON.stringify(new URL("_lock.ts", import.meta.url).href)};
    alone(${JSON.stringify(`${record}.lock`)}, () => {
      console.log("building");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); // real wait: this row is to come meanwhile
      renameSync(${JSON.stringify(`${record}.away`)}, ${JSON.stringify(record)});
    });
  `;
  const other = spawn(process.execPath, ["--input-type=module", "-e", code], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 20_000,
  });
  const ended = once(other, "exit");
  await once(other.stdout, "data");
  const before = builds;
  expect(sharedIn("waited for").file).toBe(file);
  expect(builds).toBe(before);
  expect(await ended).toEqual([0, null]);
});

it("builds a shared fixture whose builder died", () => {
  const record = sharedIn("left").record;
  const ended = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore", timeout: 20_000 });
  rmSync(record);
  writeFileSync(`${record}.lock`, String(ended.pid));
  const before = builds;
  expect(existsSync(sharedIn("left").file)).toBe(true);
  expect(builds).toBe(before + 1);
  expect(existsSync(`${record}.lock`)).toBe(false);
});

it("leaves no lock where a shared fixture's build throws, so that the next one builds it", () => {
  const fails = () => {
    throw new Error("no such fixture");
  };
  expect(() => sharedIn("thrown", fails)).toThrow("no such fixture");
  const { file, locks } = sharedIn("other");
  expect([existsSync(file), locks]).toEqual([true, []]);
  expect(existsSync(sharedIn("thrown").file)).toBe(true);
});

it("keeps what git said in a copy for the copies of later runs, by the state it was asked in", async () => {
  let copies = 0;
  /** What `name` keeps of the question "q <its folder>" in a new copy, after `set`, where one is given. */
  const asked = async (run: KeptFixtures, name: string, set?: (cwd: string) => string) => {
    const kept = run.take("copied", false, () => {
      const dir = `${madeIn("")}/repo`;
      mkdirSync(dir);
      return dir;
    });
    const dir = run.copy(kept, `${ROOT.replaceAll("\\", "/")}/c${copies++}-`);
    expect(run.answers(dir)).toBeUndefined(); // no state: a row changes it
    return run.keepAnswers(name, async () => {
      const answers = run.answers(dir)!;
      const question = answers.asKept(`q ${dir}`);
      if (set !== undefined) {
        answers.set(question, { code: 0, out: Buffer.from(set(dir)), said: dir });
      }
      const end = answers.get(question);
      return end && [end.out.toString() === `in ${dir}`, end.said === dir];
    });
  };
  const run = new KeptFixtures(FILE, STORE);
  expect(await asked(run, "one")).toBeUndefined();
  expect(await asked(run, "one", (dir) => `in ${dir}`)).toEqual([true, true]);
  expect(await asked(run, "two")).toBeUndefined();
  const later = new KeptFixtures(FILE, STORE);
  expect(await asked(later, "one")).toEqual([true, true]);
  expect(await asked(later, "two")).toBeUndefined();

  const changing = asked(later, "three", (dir) => {
    writeFileSync(`${dir}/more`, "");
    return "";
  });
  await expect(changing).rejects.toThrow("A copy was changed while git's answers in it were kept");
  expect(await asked(new KeptFixtures(FILE, STORE), "three")).toBeUndefined();
});

it.each([
  ["a helper", 'import { a } from "./_a";\n', "_a.ts"],
  ["a helper of a helper", 'import { b } from "./_b";\n', "_a.ts"],
  ["a module in another folder, all on lines of their own", 'import {\n  a,\n} from "./in/a.mjs";\n', "in/a.mjs"],
  ["a module imported as the test runs", 'const { a } = await import("./in/a.mjs");\n', "in/a.mjs"],
  ["a module for its effects", 'import "./in/a.mjs";\n', "in/a.mjs"],
])("shares no fixture between two texts of %s", (_title, text, name) => {
  mkdirSync(join(ROOT, "in"), { recursive: true });
  writeFileSync(join(ROOT, "_b.ts"), 'export { a as b } from "./_a";\n');
  writeFileSync(FILE, text);
  const paths = ["1", "2", "1"].map((value) => {
    writeFileSync(join(ROOT, name), `export const a = ${value};\n`);
    return taken(new KeptFixtures(FILE, STORE), value);
  });
  expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(["1", "2", "1"]);
  expect(paths[2]).toBe(paths[0]);
});

it("tells two copies of one fixture apart whichever is asked first", async () => {
  /** What is known of the copies "a" and "b", asked in the order of `names`: each first tells its own name. */
  const known = async (turn: string, names: readonly string[]) => {
    const run = new KeptFixtures(FILE, STORE);
    const kept = run.take("two copies", false, () => {
      const dir = `${madeIn("")}/repo`;
      mkdirSync(dir);
      return dir;
    });
    const copy = (name: string) => run.copy(kept, `${ROOT.replaceAll("\\", "/")}/${turn}-${name}-`, name);
    const dirs = new Map(["a", "b"].map((name) => [name, copy(name)]));
    return run.keepAnswers("two", async () =>
      names.map((name) => {
        const answers = run.answers(dirs.get(name)!)!;
        const told = answers.get("q")?.out.toString();
        answers.set("q", { code: 0, out: Buffer.from(name), said: "" });
        return told;
      }),
    );
  };
  expect(await known("first", ["a", "b"])).toEqual([undefined, undefined]);
  expect(await known("again", ["a", "b"])).toEqual(["a", "b"]);
  expect(await known("turned", ["b", "a"])).toEqual([undefined, undefined]);
});

it("builds no fixture anew for a helper that only asks, whose methods and functions no build may call", () => {
  class Asks {
    public ask(): string {
      return "said";
    }
  }
  const [asking, building] = [join(ROOT, "_asks.ts"), join(ROOT, "_builds.ts")];
  const take = (asks: string, builds: string) => {
    writeFileSync(asking, `import "./_builds"; // ${asks}`);
    writeFileSync(building, builds);
    return taken(new KeptFixtures(FILE, STORE));
  };
  writeFileSync(FILE, 'import "./_asks";\n');
  expect(take("1", "1")).not.toBe(take("2", "1")); // not told that it asks alone
  asksAlone(asking, Asks.prototype);
  const path = take("1", "1");
  expect(take("2", "1")).toBe(path);
  expect(take("1", "2")).not.toBe(path);

  const run = new KeptFixtures(FILE, STORE);
  expect(() => run.take("asks", false, () => new Asks().ask())).toThrow("A kept fixture's build calls Asks.ask");
  expect(() => run.take("told", false, () => refuseInBuild("told"))).toThrow("A kept fixture's build calls told");
  expect(new Asks().ask()).toBe("said");
  writeFileSync(FILE, "5");
});

it("refuses a test file whose import it cannot follow", () => {
  writeFileSync(FILE, 'import { a } from "./none";\n');
  expect(() => new KeptFixtures(FILE, STORE)).toThrow("No file a kept fixture may be made by: ./none");
  writeFileSync(FILE, "5");
});

it("refuses a fixture whose build asks GitRepository, which later answers as ever", () => {
  const run = new KeptFixtures(FILE, STORE);
  const repository = new GitRepository({ root: ROOT });
  const ask = () => repository.statusSync([ROOT]);
  const before = ask();
  expect(() => run.take("product", false, ask)).toThrow("A kept fixture's build calls GitRepository.statusSync");
  expect(ask()).toEqual(before);
});

it.skipIf(process.platform === "win32")("copies a fixture with its links, its modes and its times", () => {
  const run = new KeptFixtures(FILE, STORE);
  const kept = run.take("all kinds", false, () => {
    const dir = `${madeIn("")}/d`;
    mkdirSync(`${dir}/in`, { recursive: true });
    writeFileSync(`${dir}/in/file`, "text");
    symlinkSync("in", `${dir}/link`);
    chmodSync(`${dir}/in/file`, 0o755);
    chmodSync(`${dir}/in`, 0o500);
    lutimesSync(`${dir}/link`, 1e9, 1e9);
    [`${dir}/in/file`, `${dir}/in`, dir].forEach((path, i) => utimesSync(path, 1e9, 1e9 + i));
    return dir;
  });
  const copy = run.copy(kept, `${ROOT.replaceAll("\\", "/")}/all-`);
  const told = (dir: string) =>
    ["", "/in", "/in/file", "/link"].map((name) => {
      const { mode, size, mtimeMs } = lstatSync(dir + name);
      return [name, mode, name === "/in/file" && size, mtimeMs];
    });
  expect(told(copy)).toEqual(told(kept));
  expect([readlinkSync(`${copy}/link`), readFileSync(`${copy}/link/file`, "utf8")]).toEqual(["in", "text"]);
  [kept, copy].forEach((dir) => chmodSync(`${dir}/in`, 0o755)); // for the folders to be removed
});

it("refuses a fixture whose value holds the environment, which its record would give to every run", () => {
  const run = new KeptFixtures(FILE, STORE);
  expect(() => run.take("env", false, () => ({ env: { ...process.env } }))).toThrow("holds the environment");
});

it("refuses a fixture whose build writes to the folder of the test file's own rows, too", () => {
  const own = tmpRoot("a");
  const run = new KeptFixtures(FILE, STORE);
  try {
    expect(() => run.take("beside", false, () => mkdirSync(own))).toThrow("wrote beside it");
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

it("builds a fixture anew after half a day where git dates a linked work tree in it, and no other", () => {
  const files = { linked: ".git/worktrees/w/gitdir", plain: "gitdir" };
  const run = (name: string, path: string) =>
    new KeptFixtures(FILE, STORE).take(name, false, () => {
      const file = join(madeIn(""), path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
      return file;
    });
  const now = Date.now();
  const first = Object.entries(files).map(([name, path]) => run(name, path));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const after = [11, 13].map((hours) => {
      vi.setSystemTime(now + hours * 3_600_000);
      return Object.entries(files).map(([name, path], i) => run(name, path) === first[i]);
    });
    expect(after).toEqual([
      [true, true],
      [false, true],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("knows a fixture by no GIT_ variable of the terminal the tests are started from", () => {
  const variables = (): [string, string][] => JSON.parse(surroundings()).at(-1);
  const own = process.env.GIT_CONFIG_GLOBAL;
  expect(variables()).toEqual([["GIT_CONFIG_GLOBAL", expect.any(String)]]);
  try {
    process.env.GIT_EDITOR = "of the terminal";
    dropGitEnv();
    expect(variables()).toEqual([]);
  } finally {
    delete process.env.GIT_EDITOR;
    process.env.GIT_CONFIG_GLOBAL = own;
  }
});

it("shares a fixture among checkouts: none is known by the path of one, and one that names it is refused", () => {
  const checkout = resolve(import.meta.dirname, "../..");
  expect(process.env["GIT_CONFIG_GLOBAL"]).toContain(checkout);
  expect(surroundings()).not.toContain(checkout);
  const run = new KeptFixtures(FILE, STORE);
  expect(() => run.take("in", false, () => writeFileSync(join(madeIn(""), "file"), `path = ${checkout}/x`))).toThrow(
    "names this checkout",
  );
  expect(() => run.take("url", false, () => writeFileSync(join(madeIn(""), "file"), `file://${checkout}`))).toThrow(
    "names this checkout",
  );
  // its path in another's, as /work in /worktrees
  const others = `/elsewhere${checkout}/x ${checkout}trees/x ${checkout}.git`;
  expect(run.take("others", false, () => (writeFileSync(join(madeIn(""), "file"), others), 1))).toBe(1);
});

it("refuses a fixture that names a folder only this process has", () => {
  const run = new KeptFixtures(FILE, STORE);
  expect(() => run.take("other", false, () => writeFileSync(join(madeIn("none"), "file"), `path = ${ROOT}/x`))).toThrow(
    "names a folder of this process",
  );
});
