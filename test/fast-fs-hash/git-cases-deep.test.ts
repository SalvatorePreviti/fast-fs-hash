// Inputs of more levels than a pool thread's stack has room for: a call a level ends node, so our calls on them are
// made in a child process, where an end is a failed row.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-deep");

afterAll(() => cases.clean());

const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));

/** The answers of `calls` on a GitRepository of `dir`, made in a child process (_child-process-helper's git-calls),
 *  or how that process ended. */
function inChild(dir: string, ...calls: readonly unknown[][]): Promise<unknown> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [helper], {
      env: cases.env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60_000,
    });
    let said = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => (said += part));
    child.stdin.on("error", () => {}); // a child that ended early, told by its status
    child.stdin.end(JSON.stringify({ mode: "git-calls", dir, calls }));
    child.on("error", failed);
    child.on("close", (status, signal) => done(status === 0 ? JSON.parse(said) : { status, signal }));
  });
}

describe("a pattern of 5,000 stars", () => {
  // Git calls itself at each star, and tries all twice at each `**/`: it is asked of few
  const rows = (stars: number, folders: number): readonly [text: string, ignored: string, kept: string][] => [
    ["*a".repeat(stars), "a".repeat(stars), "a".repeat(stars - 1)],
    [`${"*a".repeat(stars)}*b`, `${"a".repeat(stars)}b`, `${"a".repeat(stars - 1)}b`],
    [`d/${"**/a/".repeat(folders)}f`, `d/b/${"a/".repeat(folders)}f`, `d/b/${"a/".repeat(folders - 1)}f`],
    [`e/**/${"?*".repeat(stars)}[f]`, `e/e/${"a".repeat(stars)}f`, `e/e/${"a".repeat(stars - 1)}f`],
  ];

  it("takes a name that has enough for all, and no other", async () => {
    const dir = cases.init();
    const few = rows(500, 12);
    writeFileSync(`${dir}/.gitignore`, few.map(([text]) => `${text}\n`).join(""));
    const names = few.flatMap(([, ignored, kept]) => [ignored, kept]);
    expect(await cases.expectIgnored(dir, names)).toEqual(few.map(([, ignored]) => ignored));

    const many = rows(5000, 5000);
    writeFileSync(`${dir}/.gitignore`, many.map(([text]) => `${text}\n`).join(""));
    const asked = many.flatMap(([, ignored, kept]) => [`${dir}/${ignored}`, `${dir}/${kept}`]);
    const says = many.flatMap(() => [true, false]);
    expect(await inChild(dir, ["isIgnoredSync", asked], ["isIgnored", asked])).toEqual([says, says]);
  });
});

describe("a path of 5,000 folders", () => {
  const DEEP = "a/".repeat(5000);
  const files = { ".gitignore": "x\n/out/\nin/**/a/a/y\n", "in/.gitignore": "*.log\n!a/**/kept.log\n" };

  it("is judged by the rules of the folders there are, where those below are missing", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, files);
      return dir;
    });
    const ignored = [`${DEEP}x`, `in/${DEEP}b.log`, `in/${DEEP}y`, `out/${DEEP}z`, `${DEEP}x/`];
    const asked = [...ignored, `${DEEP}y`, `in/${DEEP}kept.log`, `${DEEP}b.log`, DEEP];
    const said = await cases.ask(
      dir,
      ["check-ignore", "--no-index", "-z", "--stdin"],
      cases.env,
      `${asked.join("\0")}\0`,
    );
    expect(String(said)).toBe(ignored.map((name) => `${name}\0`).join(""));
    const says = asked.map((name) => ignored.includes(name));
    const paths = asked.map((name) => `${dir}/${name}`);
    expect(await inChild(dir, ["isIgnoredSync", paths], ["isIgnored", paths])).toEqual([says, says]);
  });

  it("leaves its rules to be freed by a call on another thread", async () => {
    const dir = cases.init();
    cases.puts(dir, files);
    const config = ["append", `${dir}/.git/config`, "[core]\n\tignoreCase = true\n"]; // none of them stands
    const after = ["isIgnored", [`${dir}/X`, `${dir}/${DEEP}X`]];
    expect(await inChild(dir, ["isIgnoredSync", [`${dir}/${DEEP}x`]], config, after)).toEqual([[true], [true, true]]);
  });

  it("has no state git can tell, and the attributes of the folders there are", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { ".gitattributes": "x k=1\na/** k=2\n" });
      return dir;
    });
    const asked = [`${dir}/${DEEP}x`];
    const [, says] = (await cases.ask(dir, ["check-attr", "-z", "k", "--", `${DEEP}x`]))!.toString().split(/\0k\0/);
    expect(says).toBe("2\0");
    const calls = [
      ["statusSync", asked],
      ["status", asked],
      ["attributeSync", asked, "k"],
      ["attribute", asked, "k"],
    ];
    expect(await inChild(dir, ...calls)).toEqual([["unknown"], ["unknown"], ["2"], ["2"]]);
  });
});

describe("a folder missing when its entries were asked of", () => {
  it("is read once it is there, as those in it are", async () => {
    const dir = cases.init();
    cases.puts(dir, { ".gitignore": "x\n" });
    const repository = cases.repository(dir);
    const asked = ["a/b/c/x", "a/b/c/y", "a/b/y"].map((name) => `${dir}/${name}`);
    const seen = [repository.isIgnoredSync(asked)];
    cases.puts(dir, { "a/b/c/.gitignore": "y\n!x\n" });
    seen.push(repository.isIgnoredSync(asked), await repository.isIgnored(asked));
    expect(seen).toEqual([
      [true, false, false],
      [false, true, false],
      [false, true, false],
    ]);
    expect(await cases.expectIgnored(dir, ["a/b/c/x", "a/b/c/y", "a/b/y"])).toEqual(["a/b/c/y"]);
  });
});

const isWindows = process.platform === "win32";
const PATH_MAX = process.platform === "linux" ? 4096 : 1024; // limits.h's
/** How many folders of a one-letter name a path below `dir` may hold, PATH_MAX and some room for the rest left. */
const levelsBelow = (dir: string) => Math.floor((PATH_MAX - 124 - dir.length) / 2);

// Windows opens no path this long without its prefix, and git for Windows none
it.skipIf(isWindows)(
  `tells a file deleted in as many folders as PATH_MAX (${PATH_MAX}) holds, those gone`,
  async () => {
    const { dir, name } = cases.kept(() => {
      const dir = cases.init();
      const name = `${"a/".repeat(levelsBelow(dir))}f`;
      cases.puts(dir, { [name]: "" });
      cases.trees(dir, [{ [name]: "" }]); // its trees in one pack: git commit then writes no file for each
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-q", "-m", "c");
      execFileSync("rm", ["-r", `${dir}/a`]); // rmSync's own calls pass the stack at such a depth
      return { dir, name };
    });
    expect(String(await cases.ask(dir, ["status", "--porcelain", "-z"]))).toBe(` D ${name}\0`);
    const asked = [`${dir}/${name}`];
    expect(await inChild(dir, ["statusSync", asked], ["status", asked])).toEqual([["deleted"], ["deleted"]]);
  },
);

it.skipIf(isWindows)(`lists a ref in as many folders as PATH_MAX (${PATH_MAX}) holds`, async () => {
  const { dir, oid, names } = cases.kept(() => {
    const dir = cases.repo({ f: "" });
    const oid = cases.git(dir, "rev-parse", "HEAD");
    const levels = levelsBelow(dir);
    const names = [1, levels >> 1, levels].map((count) => `refs/heads/${"r/".repeat(count)}z`);
    for (const name of names) {
      cases.puts(`${dir}/.git`, { [name]: `${oid}\n` });
    }
    return { dir, oid, names };
  });
  const listed = [...names].sort().map((name) => expect.objectContaining({ name, oid }));
  expect(await inChild(dir, ["refList", { prefix: "refs/heads/r" }])).toEqual([listed]);
  await cases.expectRefs(dir, names, ["refs/heads/r"]);
});

const sha1 = (...parts: readonly (string | Buffer)[]) =>
  parts.reduce((hash, part) => hash.update(part), createHash("sha1")).digest();

/** Makes the folder `dir` a repository whose one commit holds the submodule `s` at `commit`; its commit. */
function holdSubmodule(dir: string, commit: Buffer): Buffer {
  const git = `${dir}/.git`;
  const put = (kind: string, content: Buffer): Buffer => {
    const text = Buffer.concat([Buffer.from(`${kind} ${content.length}\0`), content]);
    const id = sha1(text);
    const folder = `${git}/objects/${id.toString("hex", 0, 1)}`;
    mkdirSync(folder, { recursive: true });
    writeFileSync(`${folder}/${id.toString("hex", 1)}`, deflateSync(text));
    return id;
  };
  const tree = put("tree", Buffer.concat([Buffer.from("160000 s\0"), commit]));
  const by = "a <a@b.c> 1700000000 +0000";
  const own = put("commit", Buffer.from(`tree ${tree.toString("hex")}\nauthor ${by}\ncommitter ${by}\n\nc\n`));
  const index = Buffer.alloc(12 + 64);
  index.write("DIRC");
  index.writeUInt32BE(2, 4);
  index.writeUInt32BE(1, 8);
  index.writeUInt32BE(0o160000, 12 + 24); // the stat before it is left as none
  commit.copy(index, 12 + 40);
  index.writeUInt16BE(1, 12 + 60);
  index.write("s", 12 + 62);
  writeFileSync(`${git}/index`, Buffer.concat([index, sha1(index)]));
  mkdirSync(`${git}/refs/heads`, { recursive: true });
  writeFileSync(`${git}/refs/heads/main`, `${own.toString("hex")}\n`);
  writeFileSync(`${git}/HEAD`, "ref: refs/heads/main\n");
  writeFileSync(`${git}/config`, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
  return own;
}

describe("120 repositories, each in the one before it", () => {
  it("are looked into as git looks, to the last", async () => {
    const asMade = cases.kept(() => {
      const top = cases.init();
      const levels = Array.from({ length: 120 }, (_, i) => `${top}${"/s".repeat(i)}`);
      const last = `${levels.at(-1)}/s`;
      mkdirSync(last, { recursive: true });
      cases.git(last, "init", "-q");
      cases.puts(last, { f: "" });
      let commit: Buffer = Buffer.from(cases.commit(last), "hex");
      for (const level of [...levels].reverse()) {
        commit = holdSubmodule(level, commit);
      }
      return top;
    });
    const withChange = cases.next(asMade, (top) => writeFileSync(`${top}${"/s".repeat(120)}/f`, "1"));
    const told = async (top: string) => {
      const asked = [`${top}/s`];
      const diff = ["diff", { format: "name-status" }];
      const calls = [["changesSync"], ["changes"], ["statusSync", asked], ["status", asked], diff];
      return [await inChild(top, ...calls), String(await cases.ask(top, ["status", "--porcelain", "-z"]))];
    };

    const [clean, changed] = await Promise.all([told(asMade), told(withChange)]);
    expect({ clean, changed }).toEqual({
      clean: [["", "", ["clean"], ["clean"], ""], ""],
      changed: [[" M s\0", " M s\0", ["modified"], ["modified"], "M\0s\0"], " M s\0"],
    });
  }, 60_000);
});

describe("a submodule whose work tree is that of the repository it lies in", () => {
  // git asked to look into it starts itself in it for ever: it is not asked
  it("is told by no method that looks into it", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      holdSubmodule(dir, sha1("any"));
      cases.puts(dir, { "s/.git": "gitdir: ../.git\n" });
      appendFileSync(`${dir}/.git/config`, `\tworktree = ${dir}\n`);
      return dir;
    });
    const asked = [`${dir}/s`];
    const calls = [
      ["changesSync"],
      ["changes"],
      ["diff", { format: "hunks" }],
      ["diff", { format: "name-status" }],
      ["statusSync", asked],
      ["status", asked],
    ];
    expect(await inChild(dir, ...calls)).toEqual([null, null, null, "M\0s\0", ["modified"], ["modified"]]);
  });
});
