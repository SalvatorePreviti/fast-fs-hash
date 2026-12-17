import { GitRepository, watch, Watcher } from "fast-fs-hash";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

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

  it.each(["a", null])("throws a TypeError for folders that is %j, never listing everything", async (folders) => {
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
    const from = "0".repeat(40);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.diffTreesSync({ from, folders })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.diffTrees({ from, folders })).rejects.toThrow(TypeError);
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
