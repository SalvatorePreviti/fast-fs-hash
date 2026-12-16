import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import {
  gitAttributeSync,
  gitConfigEntriesSync,
  GitIgnore,
  gitStatusSync,
  gitTrackedSync,
  gitUntrackedSync,
  Watcher,
} from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-ceiling").replaceAll("\\", "/");
const isWindows = process.platform === "win32";
const TOP = `${TMP_DIR}/Repo`;
const DEEP = `${TOP}/sub/deep`;
/** A folder's name in the two normalizations macOS opens one folder by: as made, then composed. */
const NFD = "cafe\u{301}";
const NFC = "caf\u{e9}";

/** A git directory written by hand, as git init is a process. */
function repository(top: string, files: Record<string, string>): void {
  mkdirSync(join(top, ".git/objects"), { recursive: true });
  mkdirSync(join(top, ".git/refs"));
  for (const [name, text] of Object.entries({ ".git/HEAD": "ref: refs/heads/main\n", ...files })) {
    writeFileSync(join(top, name), text);
  }
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  repository(TOP, {
    ".git/config": "[a]\nb = 1\n",
    ".gitattributes": "*.txt diff\n",
    ".gitignore": "*.log\n",
    "a.txt": "a",
  });
  mkdirSync(DEEP, { recursive: true });
  mkdirSync(`${TOP}/${NFD}/in`, { recursive: true });
  mkdirSync(`${TMP_DIR}/other`);
  symlinkSync(TOP, `${TMP_DIR}/link`, "junction");
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

/** The user's and the system's config left out, and the variable set when given. */
function envOf(ceilings: string | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_")) {
      env[name] = undefined;
    }
  }
  return {
    ...env,
    HOME: `${TMP_DIR}/home`,
    XDG_CONFIG_HOME: `${TMP_DIR}/home`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: ceilings,
  };
}

/** Whether git started in root finds a work tree. */
function gitFinds(root: string, ceilings: string | undefined): boolean {
  const env = { ...envOf(ceilings), PWD: root };
  return spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, env }).status === 0;
}

/** What each call answers from root of the work tree whose top is spelled top. */
function answers(root: string, ceilings: string | undefined, top = TOP): unknown {
  const env = envOf(ceilings);
  const file = `${top}/a.txt`;
  return {
    entries: gitConfigEntriesSync({ root, env }),
    local: gitConfigEntriesSync({ root, env, local: true }),
    attribute: gitAttributeSync([file], "diff", { root, env }),
    status: gitStatusSync([file], { root, env }),
    tracked: gitTrackedSync({ root, env })?.toString() ?? null,
    untracked: gitUntrackedSync({ root, env })?.toString() ?? null,
    ignored: new GitIgnore({ root, env }).isIgnored(`${root}/x.log`),
  };
}

const FOUND = {
  entries: [["a.b", "1"]],
  local: [["a.b", "1"]],
  attribute: ["set"],
  status: ["untracked"],
  tracked: "", // no index yet
  untracked: [".gitattributes", ".gitignore", "a.txt", ""].join("\0"),
  ignored: true,
};
const NONE = {
  entries: null,
  local: null,
  attribute: [null],
  status: ["unknown"],
  tracked: null,
  untracked: null,
  ignored: false,
};

type Row = [name: string, root: string, ceilings: string | undefined, found: boolean];

describe("GIT_CEILING_DIRECTORIES", () => {
  it.each<Row>([
    ["unset", DEEP, undefined, true],
    ["empty", DEEP, "", true],
    ["above the top", TOP, TMP_DIR, true],
    ["above the top, from below it", DEEP, TMP_DIR, true],
    ["the top, from itself", TOP, TOP, true],
    ["the top, from below it", DEEP, TOP, false],
    ["between the top and the start", DEEP, `${TOP}/sub`, false],
    ["the start", DEEP, DEEP, true],
    ["a trailing separator", DEEP, `${TOP}/`, false],
    ["the start of another name", DEEP, `${TOP}/su`, true],
    ["a second one, after a missing one", DEEP, [`${TMP_DIR}/gone/gone`, TOP].join(delimiter), false],
    ["the nearest of two", DEEP, [`${TOP}/sub`, TMP_DIR].join(delimiter), false],
    ["relative ones", DEEP, ["..", "../..", "sub"].join(delimiter), true],
    ["a link to the top", DEEP, `${TMP_DIR}/link`, false],
    ["a folder above, through the link", DEEP, `${TMP_DIR}/link/sub`, false],
    ["dots", DEEP, `${TOP}/sub/../.`, false],
  ])("stops the discovery where git stops: %s", (_name, root, ceilings, found) => {
    expect(gitFinds(root, ceilings)).toBe(found);
    expect(answers(root, ceilings)).toEqual(found ? FOUND : NONE);
  });

  it.skipIf(isWindows).each<Row>([
    ["the top after an empty entry", DEEP, `:${TOP}`, false],
    ["the top and a separator after an empty entry", DEEP, `:${TOP}/`, false],
    ["a link to the top after an empty entry", DEEP, `:${TMP_DIR}/link`, true],
    ["a link to the top before an empty entry", DEEP, `${TMP_DIR}/link:`, false],
    ["dots after an empty entry", DEEP, `:${TOP}/sub/..`, true],
    ["the root folder", DEEP, "/", true],
    ["another case of the name", DEEP, `${TMP_DIR}/repo`, true],
    ["the name as made", `${TOP}/${NFD}/in`, `${TOP}/${NFD}`, false],
    ["the name in another normalization", `${TOP}/${NFD}/in`, `${TOP}/${NFC}`, true],
  ])("takes an entry as git does: %s", (_name, root, ceilings, found) => {
    expect(gitFinds(root, ceilings)).toBe(found);
    expect(answers(root, ceilings)).toEqual(found ? FOUND : NONE);
  });

  it("compares the real path of a root reached through a link", () => {
    const link = `${TMP_DIR}/link`;
    for (const [ceilings, found] of [
      [TMP_DIR, true],
      [TOP, false],
      [link, false],
      [`${TOP}/sub`, false],
    ] as const) {
      expect(gitFinds(`${link}/sub/deep`, ceilings), ceilings).toBe(found);
      expect(answers(`${link}/sub/deep`, ceilings, link), ceilings).toEqual(found ? FOUND : NONE);
    }
  });

  it.skipIf(isWindows)("follows as many links in an entry as git does", () => {
    const links = `${TMP_DIR}/links`;
    mkdirSync(links);
    for (let i = 1; i <= 36; ++i) {
      symlinkSync(i === 1 ? TOP : `${links}/${i - 1}`, `${links}/${i}`);
    }
    const counts = [1, 20, 21, 22, 32, 33, 34, 36];
    const finds = counts.map((count) => gitFinds(DEEP, `${links}/${count}`));

    expect([finds.at(0), finds.at(-1)]).toEqual([false, true]); // the platform's limit lies between
    expect(counts.map((count) => answers(DEEP, `${links}/${count}`))).toEqual(
      finds.map((found) => (found ? FOUND : NONE)),
    );
  });

  it("keeps GitIgnore from the rules above a ceiling, where a watcher applies them", () => {
    const env = envOf(TOP);
    const watcher = new Watcher({ paths: DEEP, env });
    try {
      expect(watcher.isIgnored(`${DEEP}/x.log`, false)).toBe(true);
    } finally {
      void watcher.close();
    }
    expect(new GitIgnore({ root: DEEP, env }).isIgnored(`${DEEP}/x.log`, false)).toBe(false);
  });

  it("reads the ceilings again after GitIgnore.clear", () => {
    const link = `${TMP_DIR}/moved`;
    symlinkSync(TOP, link, "junction");
    const rules = new GitIgnore({ root: DEEP, env: envOf(link) });
    expect(rules.isIgnored(`${DEEP}/x.log`, false)).toBe(false);
    rmSync(link);
    symlinkSync(`${TMP_DIR}/other`, link, "junction");
    rules.clear();

    expect(gitFinds(DEEP, link)).toBe(true);
    expect(rules.isIgnored(`${DEEP}/x.log`, false)).toBe(true);
  });

  it("leaves GitIgnore the rules of a repository below its root", () => {
    const nested = `${TMP_DIR}/other/outer`;
    repository(nested, { ".gitignore": "*.log\n" });
    mkdirSync(`${nested}/sub`);
    repository(`${nested}/sub/inner`, { ".gitignore": "*.tmp\n" });
    const rules = new GitIgnore({ root: `${nested}/sub`, env: envOf(nested) });

    expect(
      ["x.log", "x.tmp", "node_modules", "inner/x.log", "inner/x.tmp"].map((name) =>
        rules.isIgnored(`${nested}/sub/${name}`, false),
      ),
    ).toEqual([false, false, true, false, true]);
  });
});
