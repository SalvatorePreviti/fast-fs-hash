import {
  GitIgnore,
  gitAttribute,
  gitAttributeSync,
  gitConfigEntries,
  gitConfigEntriesSync,
  gitStatus,
  gitStatusSync,
  gitUntracked,
  gitUntrackedSync,
} from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

describe("a call reading options.root", () => {
  it("throws a TypeError for a path given in place of the options, not answering for the working directory", async () => {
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
    expect(() => gitUntrackedSync(path)).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitAttribute(["a"], "text", path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitConfigEntries(path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitStatus(["a"], path)).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(gitUntracked(path)).rejects.toThrow(TypeError);
  });
});
