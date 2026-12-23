import { existsSync, utimesSync } from "node:fs";

import {
  cloneTree,
  cloneTreeSync,
  FileHashCache,
  findNearestFile,
  findNearestFileSync,
  GitRepository,
  pruneFiles,
  pruneFilesSync,
  watch,
  Watcher,
} from "fast-fs-hash";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("options-argument");

afterAll(() => cases.clean());

describe("a call whose options name the path", () => {
  it.each([
    ["with a plain environment", undefined],
    ["where the environment leaves the answer to git", "'core.x=1'"],
  ])("throws a TypeError for a path given in place of the options, %s", async (_name, parameters) => {
    vi.stubEnv("GIT_CONFIG_PARAMETERS", parameters);
    onTestFinished(() => void vi.unstubAllEnvs());
    const path = "/no/such/tree";
    const repository = new GitRepository();

    // @ts-expect-error deliberate wrong type
    expect(() => new GitRepository(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => new Watcher(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => watch(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.trackedSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.untrackedSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.searchSync("needle", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.searchLinesSync("needle", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.changesSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.refListSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.treeSync("HEAD", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.logSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.mergedIntoSync("HEAD", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.refsContainingSync("HEAD", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.tracked(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.untracked(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.search("needle", path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.searchLines("needle", path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.refList(path)).rejects.toThrow(TypeError);
  });

  it.each([["a"], [null], [[5]], [["./a", 5]], [["a", null]]])(
    "throws a TypeError for folders that is %j, never listing everything",
    async (folders) => {
      const repository = new GitRepository();
      // @ts-expect-error deliberate wrong type
      expect(() => repository.trackedSync({ folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      expect(() => repository.untrackedSync({ folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      expect(() => repository.searchSync("needle", { folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      expect(() => repository.changesSync({ folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      await expect(repository.tracked({ folders })).rejects.toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      await expect(repository.untracked({ folders })).rejects.toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      expect(() => repository.treeSync("HEAD", { folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      expect(() => repository.diffSync({ folders })).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      await expect(repository.diff({ folders })).rejects.toThrow(TypeError);
    },
  );

  it("takes null options as none in diff, as changes does", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { a: "a\n" });
      cases.git(dir, "add", "a");
      cases.git(dir, "commit", "-qm", "c");
      cases.puts(dir, { a: "b\n" });
      return dir;
    });
    const repository = cases.repository(dir);
    const modified = /^:100644 100644 [\da-f]+ 0+ M\0a\0$/;

    // @ts-expect-error deliberate wrong type
    expect(repository.diffSync(null)?.toString()).toMatch(modified);
    // @ts-expect-error deliberate wrong type
    expect((await repository.diff(null))?.toString()).toMatch(modified);
    // @ts-expect-error deliberate wrong type
    expect(repository.changesSync(null)?.toString()).toBe(" M a\0");
  });

  it.each([[Symbol("x")], [5], [{}], [{ toString: undefined }]])(
    "throws a TypeError for a prefix that is %s, never listing every ref",
    async (prefix) => {
      const repository = new GitRepository();
      // @ts-expect-error deliberate wrong type
      const options: { prefix: string } = { prefix };
      expect(() => repository.refListSync(options)).toThrow(TypeError);
      await expect(repository.refList(options)).rejects.toThrow(TypeError);
      expect(() => repository.mergedIntoSync("HEAD", options)).toThrow(TypeError);
      await expect(repository.mergedInto("HEAD", options)).rejects.toThrow(TypeError);
      expect(() => repository.refsContainingSync("HEAD", options)).toThrow(TypeError);
      await expect(repository.refsContaining("HEAD", options)).rejects.toThrow(TypeError);
    },
  );

  it("throws or answers for a Symbol in place of any text, node going on", async () => {
    const dir = cases.keptRepo({ a: "1\n" });
    // @ts-expect-error deliberate wrong type
    const symbol: string = Symbol("x");
    const git = new GitRepository({ root: dir, env: cases.env });
    expect(() => new GitRepository({ root: symbol })).toThrow(TypeError);
    expect(() => git.statusSync([symbol])).toThrow(TypeError);
    await expect(git.status([symbol])).rejects.toThrow(TypeError);
    expect(() => git.isIgnoredSync([symbol])).toThrow(TypeError);
    expect(() => git.attributeSync([symbol], "text")).toThrow(TypeError);
    expect(() => git.attributeSync([`${dir}/a`], symbol)).toThrow(TypeError);
    await expect(git.attribute([`${dir}/a`], symbol)).rejects.toThrow(TypeError);
    expect(git.refsSync([symbol, "HEAD"])).toEqual([null, expect.objectContaining({ name: "HEAD" })]);
    expect(await git.refs([symbol])).toEqual([null]);
    expect(git.resolveSync([symbol, "HEAD"])).toEqual([null, expect.any(String)]);
    // @ts-expect-error deliberate wrong type
    expect(() => git.shortIdsSync("HEAD")).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(git.shortIds("HEAD")).rejects.toThrow(TypeError);
    expect(git.shortIdsSync([symbol, "HEAD"])).toEqual([null, expect.any(String)]);
    expect(git.readSync([symbol])).toEqual([null]);
    expect(() => git.diffSync({ from: symbol })).toThrow(TypeError);
    expect(() => git.diffSync({ from: "HEAD", to: symbol })).toThrow(TypeError);
  });

  it.each<[string, (git: GitRepository, r: string) => unknown, (git: GitRepository, r: string) => Promise<unknown>]>([
    ["tree", (git, r) => git.treeSync(r), (git, r) => git.tree(r)],
    ["mergeBases left", (git, r) => git.mergeBasesSync(r, "HEAD"), (git, r) => git.mergeBases(r, "HEAD")],
    ["mergeBases right", (git, r) => git.mergeBasesSync("HEAD", r), (git, r) => git.mergeBases("HEAD", r)],
    ["isAncestor", (git, r) => git.isAncestorSync("HEAD", r), (git, r) => git.isAncestor(r, "HEAD")],
    ["aheadBehind", (git, r) => git.aheadBehindSync(r, "HEAD"), (git, r) => git.aheadBehind("HEAD", r)],
    ["mergedInto", (git, r) => git.mergedIntoSync(r), (git, r) => git.mergedInto(r)],
    ["refsContaining", (git, r) => git.refsContainingSync(r), (git, r) => git.refsContaining(r)],
    ["shortId", (git, r) => git.shortIdSync(r), (git, r) => git.shortId(r)],
    ["log from", (git, r) => git.logSync({ from: [r] }), (git, r) => git.log({ from: ["HEAD", r] })],
    ["log not", (git, r) => git.logSync({ not: ["HEAD", r] }), (git, r) => git.log({ not: [r] })],
  ])(
    "%s throws a TypeError for a revision that is no string, as it would decide the whole answer",
    async (_, sync, promised) => {
      const git = new GitRepository({ root: cases.repo({ a: "1\n" }), env: cases.env });
      const revisions = { symbol: Symbol("x"), number: 5, object: {}, null: null, array: ["HEAD"] };
      for (const [label, revision] of Object.entries(revisions)) {
        // @ts-expect-error deliberate wrong type
        const r: string = revision;
        expect(() => sync(git, r), label).toThrow(TypeError);
        expect(() => sync(git, r), label).toThrow(/^git: a revision must be a string$/);
        await expect(promised(git, r), label).rejects.toBeInstanceOf(TypeError);
        await expect(promised(git, r), label).rejects.toThrow(/^git: a revision must be a string$/);
      }
    },
  );

  it("log throws a TypeError for a from or not that is neither a string, an array nor absent", async () => {
    const git = new GitRepository({ root: cases.repo({ a: "1\n" }), env: cases.env });
    for (const [label, revision] of Object.entries({ symbol: Symbol("x"), number: 5, object: {} })) {
      // @ts-expect-error deliberate wrong type
      const r: string = revision;
      expect(() => git.logSync({ from: r }), label).toThrow(TypeError);
      expect(() => git.logSync({ from: r }), label).toThrow(/^git: a revision must be a string$/);
      await expect(git.log({ not: r }), label).rejects.toBeInstanceOf(TypeError);
      await expect(git.log({ not: r }), label).rejects.toThrow(/^git: a revision must be a string$/);
    }
  });

  it("log reads each element of from and not once, answering for the value it checked", async () => {
    const git = new GitRepository({ root: cases.repo({ a: "1\n" }), env: cases.env });
    const head = git.logSync();
    // "HEAD" at the first read, 5 at the next: a second read would refuse, or stand for no revision
    const changing = (): { list: string[]; reads: () => number } => {
      let reads = 0;
      const list = new Proxy<string[]>(["HEAD"], {
        get: (target, key) => (key === "0" ? (reads++ === 0 ? "HEAD" : 5) : Reflect.get(target, key)),
      });
      return { list, reads: () => reads };
    };
    const from = changing();
    expect(git.logSync({ from: from.list })).toEqual(head);
    expect(from.reads()).toBe(1);
    const not = changing();
    expect(await git.log({ not: not.list })).toEqual([]);
    expect(not.reads()).toBe(1);
  });

  it("reads folders and pathspecs by index, never spreading a caller's list, which ends node for one of holes", async () => {
    const git = new GitRepository({ root: cases.repo({ a: "1\n" }), env: cases.env });
    // An array of 2^32 - 1 holes would take seconds and a gigabyte to end the process: its iterator stands for that
    const holes = (): string[] =>
      new Proxy<string[]>([], {
        get: (target, key) =>
          key === "length"
            ? 2 ** 32 - 1
            : key === Symbol.iterator
              ? () => {
                  throw new Error("spread");
                }
              : Reflect.get(target, key),
      });
    const refused = /^expected (folders|pathspecs) to be an array of (names|pathspecs)$/;
    expect(() => git.trackedSync({ folders: holes() })).toThrow(refused);
    await expect(git.tracked({ pathspecs: holes() })).rejects.toThrow(refused);
    expect(() => git.treeSync("HEAD", { folders: holes() })).toThrow(refused);
    expect(() => git.diffSync({ pathspecs: holes() })).toThrow(refused);
    await expect(git.untracked({ folders: holes() })).rejects.toThrow(refused);
    const sparse = ["a"];
    sparse[2] = "b";
    expect(() => git.trackedSync({ folders: sparse })).toThrow(refused);
    expect(git.trackedSync({ folders: ["a"] })?.toString()).toBe("a\0");
  });

  it("throws what an element of a list throws, and does nothing by the rest of it", async () => {
    const dir = cases.repo({ a: "1\n" });
    const thrower = <T>(items: T[]) =>
      Object.defineProperty(items, 0, {
        get() {
          throw new RangeError("no element");
        },
      });
    const list = thrower(["a", "b"]);
    const git = new GitRepository({ root: dir, env: cases.env });
    expect(() => git.logSync({ from: list })).toThrow(RangeError);
    await expect(git.log({ not: list })).rejects.toThrow(RangeError);
    expect(() => findNearestFileSync(dir, list)).toThrow(RangeError);
    await expect(findNearestFile(dir, list)).rejects.toThrow(RangeError);
    utimesSync(`${dir}/a`, 1, 1);
    expect(() => pruneFilesSync(dir, { maxAgeMs: 1, keep: list })).toThrow(RangeError);
    await expect(pruneFiles(dir, { maxAgeMs: 1, keep: list })).rejects.toThrow(RangeError);
    expect(existsSync(`${dir}/a`)).toBe(true);
    expect(() => cloneTreeSync(dir, `${dir}-sync`, { exclude: list })).toThrow(RangeError);
    expect(() => cloneTree(dir, `${dir}-async`, { exclude: list })).toThrow(RangeError);
    expect([existsSync(`${dir}-sync`), existsSync(`${dir}-async`)]).toEqual([false, false]);
    const cache = new FileHashCache({ cachePath: `${dir}/c.cache`, files: [`${dir}/a`] });
    for (const payloads of ["compressedPayloads", "uncompressedPayloads"]) {
      using session = await cache.open();
      await expect(session.write({ [payloads]: thrower([Buffer.from("p")]) })).rejects.toThrow(RangeError);
    }
  });

  it("rejects with what the making of an answer throws, and settles the calls after it", async () => {
    const dir = cases.keptRepo({ a: "1\n" });
    const repository = cases.repository(dir);
    Object.defineProperty(Object.prototype, "gitDir", {
      configurable: true,
      set() {
        throw new RangeError("no field");
      },
    });
    try {
      const [info, tracked] = await Promise.allSettled([repository.info(), repository.tracked()]);
      expect(info).toEqual({ status: "rejected", reason: new RangeError("no field") });
      expect(tracked.status).toBe("fulfilled");
    } finally {
      Reflect.deleteProperty(Object.prototype, "gitDir");
    }
    expect((await repository.info())?.top).toBe(dir);
  });

  it("rejects a watcher's getWatched with what the making of its list throws, and settles the calls after it", async () => {
    const dir = cases.keptRepo({ a: "1\n" });
    const w = new Watcher({ paths: dir, onChange: () => {} });
    onTestFinished(() => w.close());
    await w.start().flush();
    // Only the watcher's own list throws: every other array takes its first element as before
    Object.defineProperty(Array.prototype, "0", {
      configurable: true,
      set(value: unknown) {
        if (typeof value === "string" && value.startsWith(dir)) {
          throw new RangeError("no element");
        }
        Object.defineProperty(this, "0", { value, writable: true, enumerable: true, configurable: true });
      },
    });
    try {
      const [watched, written] = await Promise.allSettled([w.getWatched(), w.writeSnapshot()]);
      expect(watched).toEqual({ status: "rejected", reason: new RangeError("no element") });
      expect(written.status).toBe("fulfilled");
    } finally {
      Reflect.deleteProperty(Array.prototype, "0");
    }
    expect(await w.getWatched()).toContain(`${dir}/a`);
  });

  it.each(["HEAD", null])("throws a TypeError for names that is %j, never finding nothing", async (names) => {
    const repository = new GitRepository();
    // @ts-expect-error deliberate wrong type
    expect(() => repository.refsSync(names)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.refs(names)).rejects.toThrow(TypeError);
    for (const name of ["resolve", "read"] as const) {
      // @ts-expect-error deliberate wrong type
      expect(() => repository[`${name}Sync`](names), name).toThrow(TypeError);
      // @ts-expect-error deliberate wrong type
      await expect(repository[name](names), name).rejects.toThrow(TypeError);
    }
  });
});
