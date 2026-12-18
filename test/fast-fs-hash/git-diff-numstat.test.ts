import { chmodSync, readdirSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-diff-numstat");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** The forms that count lines, renames on and off. */
const COUNTED: readonly GitDiffOptions[] = [
  { format: "numstat" },
  { format: "numstat", renames: true },
  { format: "raw-numstat" },
  { format: "raw-numstat", renames: true, untracked: true },
];

/** Every file of `dir` but git's own as old as 2023: git then trusts the stat its index has of it. */
function age(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && !`${file.replaceAll("\\", "/")}/`.includes("/.git/")) {
      utimesSync(file, 1_700_000_000, 1_700_000_000);
    }
  }
}

/** Commits all there is, every file trusted by its stat; the commit's id. */
function commit(dir: string): string {
  age(dir);
  return cases.commit(dir);
}

/** Expects git's answer in each counting form; git's --numstat rows, a rename's as `added removed old new`. */
async function counted(dir: string, options: GitDiffOptions = {}): Promise<string[]> {
  const [numstat] = await Promise.all(COUNTED.map((form) => cases.expectDiff(dir, { ...options, ...form })));
  const renamed = await cases.expectDiff(dir, { ...options, format: "numstat", renames: true });
  const rows: string[] = [];
  for (const text of [numstat!, renamed!]) {
    const fields = text.split("\0").slice(0, -1);
    for (let i = 0; i < fields.length; ++i) {
      rows.push(fields[i]!.endsWith("\t") ? `${fields[i]}${fields[++i]} ${fields[++i]}` : fields[i]!);
    }
  }
  return rows;
}

const nul = (before: number) => `${"a".repeat(before)}\0\n`;

describe.each(FORMATS)("GitRepository.diff counting lines, %s", (_name, init) => {
  it.skipIf(isWindows)(
    "counts what each kind of change adds and removes, against a revision, the index and the work tree",
    async () => {
      const dir = cases.init(...init);
      const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`many/${i}`, `${i}\n`.repeat(i + 1)]));
      cases.puts(dir, {
        ...many,
        text: "a\nb\nc\n",
        "no-end": "a\nb",
        gone: "x\ny\n",
        mode: "m\n",
        "to-link": "t\n",
        "nul-7999": nul(7999),
        "nul-8000": nul(8000),
        "empty-before": "",
        large: "line\n".repeat(50_000),
        "moved-from": "one\ntwo\nthree\nfour\n",
      });
      symlinkSync("t1", join(dir, "link"));
      const first = commit(dir);

      cases.puts(dir, {
        ...Object.fromEntries(Object.entries(many).map(([name, text]) => [name, `${text}more\n`])),
        text: "a\nB\nc\nd\n",
        "no-end": "a\nb\nc",
        added: "n\n",
        "nul-7999": `${nul(7999)}b\n`,
        "nul-8000": `${nul(8000)}b\n`,
        "empty-before": "x\n",
        large: `${"line\n".repeat(25_000)}middle\n${"line\n".repeat(25_000)}`,
        "moved-to": "one\ntwo\nthree\nfour\nfive\n",
      });
      rmSync(join(dir, "gone"));
      rmSync(join(dir, "moved-from"));
      rmSync(join(dir, "link"));
      symlinkSync("t2", join(dir, "link"));
      rmSync(join(dir, "to-link"));
      symlinkSync("t", join(dir, "to-link"));
      chmodSync(join(dir, "mode"), 0o755);
      const second = commit(dir);

      const rows = await counted(dir, { from: first, to: second });
      for (const row of [
        "2\t1\ttext",
        "2\t1\tno-end",
        "0\t2\tgone",
        "0\t0\tmode",
        "1\t1\tto-link",
        "1\t1\tlink",
        "-\t-\tnul-7999",
        "1\t0\tnul-8000",
        "1\t0\tempty-before",
        "1\t0\tlarge",
        "1\t0\tmoved-from moved-to",
        "0\t4\tmoved-from",
        "1\t0\tmany/39",
      ]) {
        expect(rows).toContain(row);
      }
      await counted(dir, { from: second, to: first });
      expect(
        await cases.repository(dir).diff({ from: first, to: second, format: "raw-numstat", renames: true }),
      ).toEqual(cases.repository(dir).diffSync({ from: first, to: second, format: "raw-numstat", renames: true }));

      cases.puts(dir, { text: "staged\n", "staged-new": "s\n" });
      cases.git(dir, "add", "text", "staged-new");
      expect(await counted(dir, { from: first, to: INDEX })).toContain("1\t3\ttext");
      await counted(dir, { to: INDEX });

      cases.puts(dir, { text: "on disk\n", added: "n\nmore\n", untracked: "u\n", "no-end": "" });
      rmSync(join(dir, "nul-8000"));
      expect(await counted(dir)).toEqual(expect.arrayContaining(["1\t4\ttext", "1\t0\tadded", "0\t3\tno-end"]));
      expect(await counted(dir, { from: first })).toContain("0\t2\tno-end");
      age(dir);
      await counted(dir, { from: first, untracked: true });
    },
  );

  it("takes binary from the diff attribute, its driver's diff.<name>.binary, else a NUL in the first 8,000 bytes", async () => {
    const dir = cases.init(...init);
    cases.puts(dir, {
      ".gitattributes":
        "minus -diff\nbin binary\nset diff\nnodrv diff=nodrv\non diff=on\noff diff=off\ntc diff=tc\n*.crlf diff=nodrv\n",
      minus: "a\n",
      bin: "a\n",
      set: "x\0a\n",
      nodrv: "x\0a\n",
      on: "a\n",
      off: "x\0a\n",
      tc: "a\nb\n",
      "old.crlf": "one\r\ntwo\r\nthree\r\nfour\r\n",
    });
    cases.git(dir, "config", "diff.on.binary", "true");
    cases.git(dir, "config", "diff.off.binary", "false");
    cases.git(dir, "config", "diff.tc.textconv", "sed p");
    const first = commit(dir);
    for (const name of ["minus", "bin", "set", "nodrv", "on", "off", "tc"]) {
      cases.puts(dir, { [name]: "more\n" });
    }
    rmSync(join(dir, "old.crlf"));
    cases.puts(dir, { "new.crlf": "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n" });
    const second = commit(dir);

    const rows = await counted(dir, { from: first, to: second });
    for (const row of ["-\t-\tminus", "-\t-\tbin", "-\t-\tnodrv", "-\t-\ton", "1\t1\tset", "1\t1\toff", "1\t2\ttc"]) {
      expect(rows).toContain(row);
    }
    expect(rows).toContain("1\t0\told.crlf new.crlf");
    expect(await cases.expectDiff(dir, { from: first, to: second, renames: true })).toContain("R0");
    cases.puts(dir, { set: "x\0b\n", off: "x\0b\n" });
    await counted(dir, { from: first });
    cases.git(dir, "config", "diff.on.binary", "maybe");
    expect(await cases.expectDiff(dir, { from: first, to: second, format: "numstat" }), "git fails").toBeNull();
  });

  it("counts a submodule by the commit checked out, null where that is the old side's", async () => {
    const inner = cases.repo({ f: "1\n" }, ...init);
    cases.puts(inner, { f: "2\n" });
    cases.commit(inner);
    const dir = cases.repo({ g: "g\n" }, ...init);
    cases.git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", inner, "s");
    cases.git(dir, "commit", "-qm", "s");
    const sub = join(dir, "s");
    cases.git(sub, "checkout", "-q", "HEAD~1");
    expect(await counted(dir)).toEqual(["1\t1\ts", "1\t1\ts"]);
    cases.git(dir, "add", "s");
    cases.git(sub, "checkout", "-q", "main"); // HEAD's commit again, not the index's
    expect(await cases.expectDiff(dir, {})).toContain("s");
    expect(await cases.diff(dir, { format: "numstat" }), "git leaves it out, or counts changes inside it").toBe("");
    expect(cases.repository(dir).diffSync({ format: "numstat" })).toBeNull();
  });

  it("filters as git diff --diff-filter does, a `*` too", async () => {
    const dir = cases.init(...init);
    cases.puts(dir, { kept: "k\n", gone: "g\n", "moved-from": "one\ntwo\nthree\n" });
    const first = commit(dir);
    cases.puts(dir, { kept: "k2\n", added: "a\n", "moved-to": "one\ntwo\nthree\n" });
    rmSync(join(dir, "gone"));
    rmSync(join(dir, "moved-from"));
    const second = commit(dir);
    for (const filter of ["M", "R", "A*", "X*", "d", "r"]) {
      for (const form of COUNTED) {
        await cases.expectDiff(dir, { from: first, to: second, filter, ...form });
      }
    }
    expect(await cases.expectDiff(dir, { from: first, to: second, filter: "X*", format: "numstat" })).toBe("");
    expect(
      await cases.expectDiff(dir, { from: first, to: second, filter: "R", format: "numstat", renames: true }),
    ).toBe("0\t0\t\0moved-from\0moved-to\0");
  });

  it("gives null where git's config or a conversion decides the counts, where raw still answers", async () => {
    const dir = cases.init(...init);
    cases.puts(dir, { ".gitattributes": "*.t text\n*.up filter=up\n", a: "a\n" });
    const first = commit(dir);
    cases.puts(dir, { a: "a\nb\n" });
    const second = commit(dir);
    const repository = cases.repository(dir);
    const two = { from: first, to: second } as const;

    for (const [key, value, told] of [
      ["diff.algorithm", "histogram", false],
      ["diff.algorithm", "patience", false],
      ["diff.algorithm", "minimal", false],
      ["diff.algorithm", "myers", true],
      ["diff.algorithm", "MYERS", true],
      ["diff.algorithm", "default", true],
      ["core.bigFileThreshold", "512m", false],
    ] as const) {
      cases.git(dir, "config", key, value);
      await cases.expectDiff(dir, two);
      if (told) {
        expect(await counted(dir, two), `${key}=${value}`).toContain("1\t0\ta");
      } else {
        expect(repository.diffSync({ ...two, format: "numstat" }), `${key}=${value}`).toBeNull();
      }
      cases.git(dir, "config", "--unset", key);
    }
    expect(await counted(dir, two)).toEqual(["1\t0\ta", "1\t0\ta"]);

    cases.git(dir, "config", "filter.up.clean", "tr a-z A-Z");
    const untracked = { untracked: true } as const;
    cases.puts(dir, { "new.t": "1\r\n2\r\n" });
    await cases.expectDiff(dir, untracked);
    expect(repository.diffSync({ ...untracked, format: "numstat" }), "a CR an EOL rule converts").toBeNull();
    cases.puts(dir, { "new.t": "1\n2\n" });
    expect(await counted(dir, untracked)).toContain("2\t0\tnew.t");
    cases.puts(dir, { "new.up": "n\n" });
    await cases.expectDiff(dir, untracked);
    expect(repository.diffSync({ ...untracked, format: "numstat" }), "a filter").toBeNull();
  });
});
