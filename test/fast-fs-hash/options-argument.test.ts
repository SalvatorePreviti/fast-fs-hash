import { GitRepository, watch, Watcher } from "fast-fs-hash";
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
    await expect(repository.tracked(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.untracked(path)).rejects.toThrow(TypeError);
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
    const dir = cases.init();
    cases.puts(dir, { a: "a\n" });
    cases.git(dir, "add", "a");
    cases.git(dir, "commit", "-qm", "c");
    cases.puts(dir, { a: "b\n" });
    const repository = cases.repository(dir);
    const modified = /^:100644 100644 [\da-f]+ 0+ M\0a\0$/;

    // @ts-expect-error deliberate wrong type
    expect(repository.diffSync(null)?.toString()).toMatch(modified);
    // @ts-expect-error deliberate wrong type
    expect((await repository.diff(null))?.toString()).toMatch(modified);
    // @ts-expect-error deliberate wrong type
    expect(repository.changesSync(null)?.toString()).toBe(" M a\0");
  });

  it("rejects with what the making of an answer throws, and settles the calls after it", async () => {
    const dir = cases.repo({ a: "1\n" });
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
