/** `FileValueCache`: a value computed from a file once, and again when the file may have changed. */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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
    expect(read).toHaveBeenCalledTimes(2);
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
    clock.mockReturnValue(ahead * 1000 + 3100);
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
  it("computes once for calls made together, of a file just written too", async () => {
    const file = fileOf("one");
    const cache = new FileValueCache<string>();
    const read = reader();
    expect(await Promise.all([cache.get(file, read), cache.get(file, read), cache.get(file, read)])).toEqual(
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
