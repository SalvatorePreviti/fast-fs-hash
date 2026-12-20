// Inputs of more levels than a pool thread's stack has room for: a call a level ends node, so our calls on them are
// made in a child process, where an end is a failed row.
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-deep");

afterAll(() => cases.clean());

const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));

/** The answers of `calls` on a GitRepository of `dir`, made in a child process (_child-process-helper's git-calls),
 *  or how that process ended. */
function inChild(dir: string, ...calls: readonly unknown[][]): unknown {
  const said = spawnSync(process.execPath, [helper, JSON.stringify({ mode: "git-calls", dir, calls })], {
    encoding: "utf8",
    env: cases.env,
    maxBuffer: 1 << 26,
    timeout: 60_000,
  });
  return said.status === 0 ? JSON.parse(said.stdout) : { status: said.status, signal: said.signal };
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
    expect(inChild(dir, ["isIgnoredSync", asked], ["isIgnored", asked])).toEqual([says, says]);
  });
});

describe("a path of 5,000 folders", () => {
  const DEEP = "a/".repeat(5000);
  const files = { ".gitignore": "x\n/out/\nin/**/a/a/y\n", "in/.gitignore": "*.log\n!a/**/kept.log\n" };

  it("is judged by the rules of the folders there are, where those below are missing", async () => {
    const dir = cases.init();
    cases.puts(dir, files);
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
    expect(inChild(dir, ["isIgnoredSync", paths], ["isIgnored", paths])).toEqual([says, says]);
  });

  it("leaves its rules to be freed by a call on another thread", () => {
    const dir = cases.init();
    cases.puts(dir, files);
    const config = ["append", `${dir}/.git/config`, "[core]\n\tignoreCase = true\n"]; // none of them stands
    const after = ["isIgnored", [`${dir}/X`, `${dir}/${DEEP}X`]];
    expect(inChild(dir, ["isIgnoredSync", [`${dir}/${DEEP}x`]], config, after)).toEqual([[true], [true, true]]);
  });

  it("has no state git can tell, and the attributes of the folders there are", async () => {
    const dir = cases.init();
    cases.puts(dir, { ".gitattributes": "x k=1\na/** k=2\n" });
    const asked = [`${dir}/${DEEP}x`];
    const [, says] = (await cases.ask(dir, ["check-attr", "-z", "k", "--", `${DEEP}x`]))!.toString().split(/\0k\0/);
    expect(says).toBe("2\0");
    const calls = [
      ["statusSync", asked],
      ["status", asked],
      ["attributeSync", asked, "k"],
      ["attribute", asked, "k"],
    ];
    expect(inChild(dir, ...calls)).toEqual([["unknown"], ["unknown"], ["2"], ["2"]]);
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

// Windows opens no path this long without its prefix, and git for Windows none
it.skipIf(isWindows)("tells a file deleted in as many folders as a path may have, those folders gone", async () => {
  const dir = cases.init();
  const name = `${"a/".repeat(Math.floor((900 - dir.length) / 2))}f`;
  cases.puts(dir, { [name]: "" });
  cases.git(dir, "add", "-A");
  cases.git(dir, "commit", "-q", "-m", "c");
  rmSync(`${dir}/a`, { recursive: true });
  expect(String(await cases.ask(dir, ["status", "--porcelain", "-z"]))).toBe(` D ${name}\0`);
  const asked = [`${dir}/${name}`];
  expect(inChild(dir, ["statusSync", asked], ["status", asked])).toEqual([["deleted"], ["deleted"]]);
});

it.skipIf(isWindows)("lists a ref in as many folders as a path may have", async () => {
  const dir = cases.repo({ f: "" });
  const oid = cases.git(dir, "rev-parse", "HEAD");
  const levels = Math.floor((900 - dir.length) / 2);
  const names = [1, levels >> 1, levels].map((count) => `refs/heads/${"r/".repeat(count)}z`);
  for (const name of names) {
    cases.puts(`${dir}/.git`, { [name]: `${oid}\n` });
  }
  const listed = [...names].sort().map((name) => expect.objectContaining({ name, oid }));
  expect(inChild(dir, ["refList", { prefix: "refs/heads/r" }])).toEqual([listed]);
  await cases.expectRefs(dir, names, ["refs/heads/r"]);
});
