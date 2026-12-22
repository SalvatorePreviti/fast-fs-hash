/** Tests: the fixtures kept between runs, which no row may change (_kept.ts). */

import { chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { KeptFixtures, madeIn } from "./_kept";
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
  expect(taken(new KeptFixtures(`${FILE}?rows=1of8`, STORE))).toBe(path);
  expect(builds).toBe(1);

  writeFileSync(FILE, "2");
  expect(readFileSync(taken(new KeptFixtures(FILE, STORE), "two"), "utf8")).toBe("two");
  expect(readFileSync(path, "utf8")).toBe("one");
  expect(builds).toBe(2);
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

it("refuses a fixture that names a folder only this process has", () => {
  const run = new KeptFixtures(FILE, STORE);
  expect(() => run.take("other", false, () => writeFileSync(join(madeIn("none"), "file"), `path = ${ROOT}/x`))).toThrow(
    "names a folder of this process",
  );
});
