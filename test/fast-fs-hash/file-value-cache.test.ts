/** `FileValueCache`: a value computed from a file once, and again when the file may have changed. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { FileValueCache } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("file-value-cache");
const PAST = 1_000_000_000;
let made = 0;

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function fileOf(text: string): string {
  const file = path.join(ROOT, `${++made}.txt`);
  writeFileSync(file, text);
  return file;
}

/** The clock moved on, so that files just written are old enough to trust: their ctime cannot be set back. */
function later(ms = 10_000): void {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => void vi.restoreAllMocks());
}

const reader = () => vi.fn((file: string) => readFileSync(file, "utf8"));

describe.each(["get", "getSync"] as const)("FileValueCache.%s", (method) => {
  const ask = async <T>(cache: FileValueCache<T>, file: string, compute: (file: string) => T) =>
    cache[method](file, compute);

  it("computes once while the file is unchanged", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    later();
    expect(await ask(cache, file, read)).toBe("one");
    expect(await ask(cache, file, read)).toBe("one");
    expect(cache.getSync(file, read)).toBe("one");
    expect(read.mock.calls).toEqual([[file]]);
  });

  it("takes the caller's Stats in place of its own", async () => {
    const file = fileOf("one");
    const stats = statSync(file);
    const cache = new FileValueCache<string>();
    const read = reader();
    later();
    expect(await cache[method](file, read, stats)).toBe("one");
    expect(await ask(cache, file, read)).toBe("one"); // the same stamp as its own
    rmSync(file);
    expect(await cache[method](file, read, stats)).toBe("one");
    expect(read).toHaveBeenCalledTimes(1);
    writeFileSync(file, "three");
    expect(await cache[method](file, read, statSync(file))).toBe("three");
  });

  it("does not keep a value under the Stats of a folder", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    later();
    await cache[method](file, read, statSync(ROOT));
    await cache[method](file, read, statSync(ROOT));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps undefined as any value", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<undefined>();
    const compute = vi.fn(() => undefined);
    later();
    await ask(cache, file, compute);
    await ask(cache, file, compute);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it("computes again after an edit of the same size that puts the mtime back", async () => {
    const file = fileOf("one");
    utimesSync(file, PAST, PAST);
    const cache = new FileValueCache<string>();
    later();
    expect(await ask(cache, file, reader())).toBe("one");
    await vi.waitFor(() => {
      // Until the volume's clock has moved: a coarse one may give the edit the old ctime.
      const before = statSync(file).ctimeMs;
      writeFileSync(file, "two");
      utimesSync(file, PAST, PAST);
      expect(statSync(file).ctimeMs).not.toBe(before);
    });
    expect(await ask(cache, file, reader())).toBe("two");
  });

  it("computes again when another file of the same size and mtime takes its name", async () => {
    const file = fileOf("one");
    const other = fileOf("two");
    utimesSync(file, PAST, PAST);
    utimesSync(other, PAST, PAST);
    const cache = new FileValueCache<string>();
    later();
    expect(await ask(cache, file, reader())).toBe("one");
    renameSync(other, file);
    expect(await ask(cache, file, reader())).toBe("two");
  });

  it("does not keep the value of a file changed a moment ago", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    vi.spyOn(Date, "now").mockReturnValue(Math.floor(statSync(file).ctimeMs) + 20);
    onTestFinished(() => void vi.restoreAllMocks());
    await ask(cache, file, read);
    await ask(cache, file, read);
    await cache[method](file, read, statSync(file));
    await cache[method](file, read, statSync(file));
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("waits longer to trust a whole-second time", async () => {
    const file = fileOf("one");
    const ahead = Math.ceil(Date.now() / 1000) + 100;
    utimesSync(file, ahead, ahead);
    const cache = new FileValueCache<string>();
    const read = reader();
    const clock = vi.spyOn(Date, "now").mockReturnValue(ahead * 1000 + 2900);
    onTestFinished(() => void vi.restoreAllMocks());
    await ask(cache, file, read);
    await ask(cache, file, read);
    expect(read).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(ahead * 1000 + 3000);
    await ask(cache, file, read);
    await ask(cache, file, read);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not serve what was computed while the file changed", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    later();
    const first = await ask(cache, file, (at) => {
      const text = readFileSync(at, "utf8");
      writeFileSync(at, "changed");
      return text;
    });
    expect(first).toBe("one");
    expect(await ask(cache, file, reader())).toBe("changed");
  });

  it("keeps nothing of a compute that throws", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    later();
    const failing = () => {
      throw new Error("no parse");
    };
    await expect(ask(cache, file, failing)).rejects.toThrow("no parse");
    expect(await ask(cache, file, reader())).toBe("one");
  });

  it("leaves a missing file, a folder, and a path node refuses to compute and keeps none", async () => {
    const cache = new FileValueCache<string | null>({ maxFiles: 1 });
    const none = vi.fn(() => null);
    const file = fileOf("one");
    later();
    expect(await ask(cache, file, reader())).toBe("one");
    for (const at of [path.join(ROOT, "missing"), ROOT, "\0virtual"]) {
      none.mockClear();
      expect(await ask(cache, at, none)).toBeNull();
      expect(await ask(cache, at, none)).toBeNull();
      expect(none).toHaveBeenCalledTimes(2);
    }
    expect(await ask(cache, file, none)).toBe("one"); // none took its place
  });

  it("drops the file asked longest ago past maxFiles", async () => {
    const [a, b, c] = [fileOf("a"), fileOf("b"), fileOf("c")];
    const cache = new FileValueCache<string>({ maxFiles: 2 });
    const read = reader();
    later();
    for (const file of [a, b, a, c, a, b]) {
      await ask(cache, file, read);
    }
    expect(read.mock.calls.flat()).toEqual([a, b, c, b]);
  });
});

describe("FileValueCache.get, several at once", () => {
  it.each([
    ["their own stat", [false, false, false]],
    ["the caller's", [true, true, true]],
    ["the caller's for the first alone", [true, false, false]],
    ["the caller's for the last alone", [false, false, true]],
  ])("computes once for calls made together, of a file just written too, by %s", async (_name, given) => {
    const file = fileOf("one");
    const stats = statSync(file);
    const cache = new FileValueCache<string>();
    const read = reader();
    expect(await Promise.all(given.map((has) => cache.get(file, read, has ? stats : undefined)))).toEqual(
      Array.from({ length: 3 }, () => "one"),
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

  /** A get of `file` whose compute has read it and waits for `finish`. */
  async function underWay(cache: FileValueCache<string>, file: string) {
    let finish = () => {};
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const compute = vi.fn(async (at: string) => {
      const text = readFileSync(at, "utf8");
      await promise;
      return text;
    });
    const value = cache.get(file, compute);
    await vi.waitFor(() => expect(compute).toHaveBeenCalled());
    return { value, finish };
  }

  it("shares a compute under way while the file is as it was", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    later();
    const { value, finish } = await underWay(cache, file);
    const second = cache.get(file, read);
    setTimeout(() => finish(), 20);
    expect(await Promise.all([value, second])).toEqual(["one", "one"]);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["old enough to trust", 10_000],
    ["just written", 0],
  ])("computes anew for a call made after a write, the file %s", async (_name, ms) => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    later(ms);
    const { value, finish } = await underWay(cache, file);
    writeFileSync(file, "two");
    expect(await cache.get(file, reader())).toBe("two");
    finish();
    expect(await value).toBe("one");
    expect(await cache.get(file, reader())).toBe("two");
  });

  it("keeps what getSync computed after a write, though a get begun before it ends later", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    later();
    const { value, finish } = await underWay(cache, file);
    writeFileSync(file, "two");
    expect(cache.getSync(file, read)).toBe("two");
    finish();
    expect(await value).toBe("one");
    expect(cache.getSync(file, read)).toBe("two");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("gives a failure to all who share it, and computes again after", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    later();
    const failing = vi.fn(async () => Promise.reject(new Error("no parse")));
    const settled = await Promise.allSettled([cache.get(file, failing), cache.get(file, failing)]);
    expect(settled.map((each) => each.status)).toEqual(["rejected", "rejected"]);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await cache.get(file, reader())).toBe("one");
  });
});

describe("FileValueCache kept on disk", () => {
  /** A place for a cache file, alone in its folder. */
  function place(): string {
    const folder = path.join(ROOT, `disk-${++made}`);
    mkdirSync(folder);
    return path.join(folder, "values.json");
  }

  const open = <T = string>(file: string, version = "1", maxFiles?: number) =>
    new FileValueCache<T>({ maxFiles, disk: { file, version } });

  /** The values a run keeps in `disk` for `files`, each its text. */
  function save(disk: string, files: readonly string[], version?: string): void {
    const cache = open(disk, version);
    for (const file of files) {
      cache.getSync(file, reader());
    }
    cache.saveSync();
  }

  /** Those of `files` the next run finds no value for. */
  function computed(disk: string, files: readonly string[], version?: string, maxFiles?: number): string[] {
    const cache = open(disk, version, maxFiles);
    const read = reader();
    for (const file of files) {
      expect(cache.getSync(file, read)).toBe(readFileSync(file, "utf8"));
    }
    return read.mock.calls.flat();
  }

  it.each(["get", "getSync"] as const)("%s gives the next run the value of an unchanged file alone", async (method) => {
    const [same, edited] = [fileOf("same"), fileOf("one")];
    const disk = place();
    later();
    const first = open<{ text: string } | null>(disk);
    await first[method](same, (at) => ({ text: readFileSync(at, "utf8") }));
    await first[method](edited, () => null);
    first.saveSync();

    const second = open<{ text: string } | null>(disk);
    const compute = vi.fn(() => ({ text: "computed" }));
    expect(await second[method](same, compute)).toEqual({ text: "same" });
    expect(await second[method](edited, compute)).toBeNull();
    expect(compute).not.toHaveBeenCalled();
    writeFileSync(edited, "longer");
    expect(await open<{ text: string } | null>(disk)[method](edited, compute)).toEqual({ text: "computed" });
  });

  it("drops the values of another version, on disk too once saved", () => {
    const [a, b] = [fileOf("a"), fileOf("b")];
    const disk = place();
    later();
    save(disk, [a, b], "1");
    expect(computed(disk, [a, b], "2")).toEqual([a, b]);
    save(disk, [a], "2");
    expect(computed(disk, [a, b], "2")).toEqual([b]);
    expect(computed(disk, [a, b], "1")).toEqual([a, b]);
  });

  it("does not save the value of a file changed too near its get to trust", () => {
    const [young, old] = [fileOf("young"), fileOf("old")];
    const disk = place();
    const { mtimeMs, ctimeMs } = statSync(old);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Math.max(mtimeMs, ctimeMs) + 50); // just old enough
    onTestFinished(() => void vi.restoreAllMocks());
    const cache = open(disk);
    cache.getSync(old, reader());
    clock.mockReturnValue(statSync(young).ctimeMs + 10);
    cache.getSync(young, reader());
    clock.mockReturnValue(statSync(young).ctimeMs + 10_000);
    cache.saveSync();
    expect(computed(disk, [young, old])).toEqual([young]);
  });

  /** `saved` with a row more at its end, made of its first. */
  function withRow(saved: string, make: (row: unknown[]) => unknown): string {
    const [format, version, rows] = JSON.parse(saved) as [number, string, unknown[][]];
    return JSON.stringify([format, version, [...rows, make(rows[0]!)]]);
  }

  it.each<[string, (saved: string) => string]>([
    ["empty", () => ""],
    ["cut", (saved) => saved.slice(0, -1)],
    ["with zeros where its end was", (saved) => saved.slice(0, 40) + "\0".repeat(saved.length - 40)],
    ["no list", () => "null"],
    ["with a row that is none after a good one", (saved) => withRow(saved, () => null)],
    ["with a row cut short after a good one", (saved) => withRow(saved, (row) => ["other", ...row.slice(1, 5)])],
    ["with a row that is a text", (saved) => withRow(saved, () => "sixsix")],
    ["of a newer format", (saved) => JSON.stringify([2, ...(JSON.parse(saved) as unknown[]).slice(1)])],
  ])("reads a file %s as empty, and saves over it", (_name, damage) => {
    const file = fileOf("one");
    const disk = place();
    later();
    save(disk, [file]);
    writeFileSync(disk, damage(readFileSync(disk, "utf8")));
    expect(computed(disk, [file])).toEqual([file]);
    save(disk, [file]);
    expect(computed(disk, [file])).toEqual([]);
  });

  it("throws at the save alone when the file cannot be written, and can save later", () => {
    const file = fileOf("one");
    const disk = place();
    mkdirSync(disk); // a folder in its place
    later();
    const cache = open(disk);
    expect(cache.getSync(file, reader())).toBe("one");
    expect(() => cache.saveSync()).toThrow(expect.objectContaining({ code: expect.any(String) }));
    expect(readdirSync(path.dirname(disk))).toEqual(["values.json"]);
    rmSync(disk, { recursive: true });
    cache.saveSync();
    expect(computed(disk, [file])).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says why the file cannot be written in a folder that takes none",
    () => {
      const disk = place();
      later();
      const cache = open(disk);
      cache.getSync(fileOf("one"), reader());
      chmodSync(path.dirname(disk), 0o555);
      onTestFinished(() => chmodSync(path.dirname(disk), 0o755));
      expect(() => cache.saveSync()).toThrow(expect.objectContaining({ code: "EACCES" }));
    },
  );

  it("writes only when a value was kept since the file was read or saved", () => {
    const file = fileOf("one");
    const disk = place();
    later();
    save(disk, [file]);
    const cache = open(disk);
    cache.getSync(file, reader());
    rmSync(disk);
    cache.saveSync();
    expect(existsSync(disk)).toBe(false);
    cache.getSync(fileOf("two"), reader());
    cache.saveSync();
    expect(existsSync(disk)).toBe(true);
    rmSync(disk);
    cache.saveSync();
    expect(existsSync(disk)).toBe(false);
  });

  it("keeps the values a run did not ask for, up to maxFiles, the longest unasked dropped first", () => {
    const [a, b, c] = [fileOf("a"), fileOf("b"), fileOf("c")];
    const disk = place();
    later();
    save(disk, [a, b]);
    const cache = open(disk);
    cache.getSync(a, reader());
    cache.getSync(c, reader());
    cache.saveSync();
    expect(computed(disk, [a, b, c])).toEqual([]);
    expect(computed(disk, [c, a, b], "1", 2)).toEqual([b]);
  });

  it("reads the 10,000 last asked of a file that holds more", () => {
    const [first, second] = [fileOf("first"), fileOf("second")];
    const disk = place();
    later();
    save(disk, [first, second]);
    const [format, version, rows] = JSON.parse(readFileSync(disk, "utf8")) as [number, string, unknown[][]];
    for (let i = 1; i < 10_000; ++i) {
      rows.push([`none-${i}`, 1, 1, 1, 1, ""]);
    }
    writeFileSync(disk, JSON.stringify([format, version, rows]));
    expect(computed(disk, [second, first])).toEqual([first]);
  });

  it("drops by the order of the last save: a run that kept nothing new does not save its own", () => {
    const [a, b, c] = [fileOf("a"), fileOf("b"), fileOf("c")];
    const disk = place();
    later();
    save(disk, [a, b]);
    save(disk, [a]);
    expect(computed(disk, [c, b, a], "1", 2)).toEqual([c, a]);
  });

  it("makes the folders of its file, or refuses one missing with makeFolders: false", () => {
    const file = path.join(path.dirname(place()), "gone/values.json");
    const source = fileOf("a");
    later();
    const saveTo = (makeFolders?: boolean) => {
      const cache = new FileValueCache<string>({ disk: { file, version: "1", makeFolders } });
      cache.getSync(source, () => "value");
      cache.saveSync();
    };
    expect(() => saveTo(false)).toThrow(expect.objectContaining({ code: "ENOENT", path: file }));
    expect(existsSync(path.dirname(file))).toBe(false);
    saveTo();
    expect(existsSync(file)).toBe(true);
  });

  it("throws JSON's error for a value it refuses, the file as it was and the value held", () => {
    const [a, b] = [fileOf("a"), fileOf("b")];
    const disk = place();
    later();
    save(disk, [a]);
    const before = readFileSync(disk, "utf8");
    const cache = open<bigint | string>(disk);
    cache.getSync(b, () => 1n);
    expect(() => cache.saveSync()).toThrow(TypeError);
    expect(() => cache.saveSync()).toThrow(TypeError);
    expect(readFileSync(disk, "utf8")).toBe(before);
    expect(cache.getSync(b, () => "again")).toBe(1n);
  });

  it("saves to the file and version it was made with, whatever becomes of the options", () => {
    const [a, b] = [fileOf("a"), fileOf("b")];
    const [one, two] = [place(), place()];
    later();
    const disk = { file: one, version: "1" };
    const first = new FileValueCache<string>({ disk });
    disk.file = two;
    disk.version = "2";
    const second = new FileValueCache<string>({ disk });
    first.getSync(a, reader());
    second.getSync(b, reader());
    second.saveSync();
    first.saveSync();
    expect(computed(one, [a, b], "1")).toEqual([b]);
    expect(computed(two, [a, b], "2")).toEqual([a]);
  });

  it("saves to the file it read after the process changed folder", () => {
    const file = fileOf("one");
    const disk = place();
    const elsewhere = path.dirname(place());
    const cwd = process.cwd();
    onTestFinished(() => process.chdir(cwd)); // forks pool: this file's process alone
    later();
    process.chdir(path.dirname(disk));
    const cache = open(path.basename(disk));
    process.chdir(elsewhere);
    cache.getSync(file, reader());
    cache.saveSync();
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(computed(disk, [file])).toEqual([]);
  });

  it("holds the last of two saves, whole", () => {
    const [a, b] = [fileOf("a"), fileOf("b")];
    const disk = place();
    later();
    const [first, second] = [open(disk), open(disk)];
    first.getSync(a, reader());
    second.getSync(b, reader());
    first.saveSync();
    second.saveSync();
    expect(computed(disk, [a, b])).toEqual([a]);
    expect(readdirSync(path.dirname(disk))).toEqual(["values.json"]);
  });

  it("does not save undefined, which JSON does not hold", () => {
    const file = fileOf("one");
    const disk = place();
    later();
    const cache = open<string | undefined>(disk);
    cache.getSync(file, () => undefined);
    cache.saveSync();
    expect(computed(disk, [file])).toEqual([file]);
  });

  it("makes the folder of its file", () => {
    const file = fileOf("one");
    const disk = path.join(path.dirname(place()), "a", "b", "values.json");
    later();
    save(disk, [file]);
    expect(computed(disk, [file])).toEqual([]);
  });

  it("saves nothing with no file given", () => {
    const cache = new FileValueCache<string>({ disk: undefined });
    later();
    cache.getSync(fileOf("one"), reader());
    expect(cache.saveSync()).toBeUndefined();
  });
});
