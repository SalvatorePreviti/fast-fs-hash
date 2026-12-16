import {
  GitIgnore,
  gitAttribute,
  gitAttributeSync,
  gitConfigEntries,
  gitConfigEntriesSync,
  gitRefList,
  gitRefListSync,
  gitRefs,
  gitRefsSync,
  gitStatus,
  gitStatusSync,
  gitTracked,
  gitTrackedSync,
  gitUntracked,
  gitUntrackedSync,
  gitWorktrees,
  gitWorktreesSync,
  Watcher,
  watch,
} from "fast-fs-hash";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

describe("a call whose options name the path", () => {
  it.each([
    ["with a plain environment", undefined],
    ["where the environment leaves the answer to git", "'core.x=1'"],
  ])("throws a TypeError for a path given in place of the options, %s", async (_name, parameters) => {
    vi.stubEnv("GIT_CONFIG_PARAMETERS", parameters);
    onTestFinished(() => void vi.unstubAllEnvs());
    const path = "/no/such/tree";

    // @ts-expect-error deliberate wrong type
    expect(() => new GitIgnore(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitAttributeSync(["a"], "text", path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitConfigEntriesSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitStatusSync(["a"], path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitTrackedSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitUntrackedSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitRefsSync(["HEAD"], path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitRefListSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitWorktreesSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => new Watcher(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => watch(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitAttribute(["a"], "text", path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitConfigEntries(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitStatus(["a"], path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitTracked(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitUntracked(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitRefs(["HEAD"], path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitRefList(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitWorktrees(path)).rejects.toThrow(TypeError);
  });

  it.each(["a", null])("throws a TypeError for folders that is %j, never listing everything", async (folders) => {
    // @ts-expect-error deliberate wrong type
    expect(() => gitTrackedSync({ folders })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => gitUntrackedSync({ folders })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitTracked({ folders })).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitUntracked({ folders })).rejects.toThrow(TypeError);
  });

  it.each(["HEAD", null])("throws a TypeError for names that is %j, never finding nothing", async (names) => {
    // @ts-expect-error deliberate wrong type
    expect(() => gitRefsSync(names)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitRefs(names)).rejects.toThrow(TypeError);
  });
});
