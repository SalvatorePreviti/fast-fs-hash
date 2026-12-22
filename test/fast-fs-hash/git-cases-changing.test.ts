import { appendFileSync, chmodSync, existsSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-changing");

afterAll(() => cases.clean());

const PAST = new Date(1e12);

describe("GitRepository, a file of the stat its index entry has", () => {
  const status = ["status", "--porcelain", "-z"];
  const unlocked = { ...cases.env, GIT_OPTIONAL_LOCKS: "0" }; // git status then writes no index: each asked after ours
  const both = async (dir: string) => [
    cases.repository(dir).changesSync()?.toString() ?? null,
    (await cases.ask(dir, status, unlocked))?.toString() ?? null,
  ];

  it("reads it where the index is older than the file, and fails as git where it hashes one past a threshold", async () => {
    const dir = cases.repo({ a: "one\n", b: "two\n" });
    cases.git(dir, "config", "core.trustCtime", "false"); // utimes moves the ctime, maybe to another second
    for (const name of ["a", "b"]) {
      utimesSync(`${dir}/${name}`, 1_600_000_000, 1_600_000_000);
    }
    cases.git(dir, "update-index", "--refresh");
    writeFileSync(`${dir}/a`, "ONE\n"); // of its size and time
    utimesSync(`${dir}/a`, 1_600_000_000, 1_600_000_000);
    utimesSync(`${dir}/.git/index`, 1_500_000_000, 1_500_000_000); // older than both: git takes them for racy
    expect(await both(dir)).toEqual([" M a\0", " M a\0"]);
    cases.git(dir, "config", "core.bigFileThreshold", "k");
    expect(await both(dir)).toEqual([null, null]);
  });

  it("reads one whose entry has a size of 0 but not the empty blob, where the file is emptied", async () => {
    const dir = cases.keptRepo({ a: "one\n" }, (dir) => {
      cases.git(dir, "config", "core.checkStat", "minimal"); // the times and the size alone
      // an entry of no stat, as update-index --cacheinfo makes it, and a file of the same: of no size, at time 0
      cases.git(dir, "update-index", "--cacheinfo", `100644,${cases.git(dir, "rev-parse", "HEAD:a")},a`);
      writeFileSync(`${dir}/a`, "");
      utimesSync(`${dir}/a`, 0, 0);
    });
    expect(cases.git(dir, "ls-files", "--debug", "a")).toMatch(/mtime: 0:0\n[^]*size: 0\t/);
    expect(await both(dir)).toEqual([" M a\0", " M a\0"]);
  });

  it("is unknown where git status hashes it, its stat moved but for its size, past a threshold it cannot read", async () => {
    const names = ["a", "b", "c"];
    const dir = cases.keptRepo({ a: "one\n", b: "two\n", c: "three\n" }, (dir) => {
      for (const name of names) {
        utimesSync(`${dir}/${name}`, 1_600_000_000, 1_600_000_000);
      }
      cases.git(dir, "update-index", "--refresh"); // the index newer than each: none racy
      utimesSync(`${dir}/a`, 1_600_000_005, 1_600_000_005); // its content the same
      writeFileSync(`${dir}/c`, "THREE\n"); // of its size
      utimesSync(`${dir}/c`, 1_600_000_005, 1_600_000_005);
      cases.git(dir, "config", "core.bigFileThreshold", "k");
    });
    // git status refreshes the index of the paths asked first, hashing a and c; b's stat stands
    const says = await Promise.all(names.map((name) => cases.ask(dir, [...status, "--", name], unlocked)));
    expect(says.map((said) => said?.toString() ?? null)).toEqual([null, "", null]);
    const paths = names.map((name) => `${dir}/${name}`);
    expect(cases.repository(dir).statusSync(paths)).toEqual(["unknown", "clean", "unknown"]);
    expect(await cases.repository(dir).status(paths)).toEqual(["unknown", "clean", "unknown"]);
    // one git cannot open is changed, the threshold never asked (ce_compare_data opens it first)
    if (process.platform !== "win32") {
      chmodSync(`${dir}/a`, 0);
      try {
        expect((await cases.ask(dir, [...status, "--", "a"], unlocked))?.toString()).toBe(" M a\0");
        expect(cases.repository(dir).statusSync([paths[0]!])).toEqual(["modified"]);
        expect(await cases.repository(dir).status([paths[0]!])).toEqual(["modified"]);
      } finally {
        chmodSync(`${dir}/a`, 0o644);
      }
    }
  });
});

describe("GitRepository, a file changed while it is read", () => {
  /** A file of `size` bytes, as the index has it but for its time, so that its content is read. */
  function large(size: number): { dir: string; file: string } {
    const dir = cases.repo({ a: "1\n", big: Buffer.alloc(size, "a line\n"), f: "1\n" });
    utimesSync(`${dir}/big`, PAST, PAST);
    return { dir, file: `${dir}/big` };
  }

  it("status() and changes() judge what is there after the change", async () => {
    const SIZE = 16 << 20;
    const { dir, file } = large(SIZE);
    const repository = cases.repository(dir);
    const paths = [file, `${dir}/f`];
    const whole = took(() => repository.statusSync(paths));
    // Each call with the file's state before the change, right where the call ended first, and after it
    for (const [ask, before, after] of [
      [() => repository.status(paths), "clean,clean", "modified,clean"],
      [() => repository.changes(), "", " M big\0"],
      [() => repository.changes({ renames: true }), "", " M big\0"],
    ] as const) {
      let judged = 0;
      for (let i = 0; i < 40 && judged < 3; i++) {
        truncateSync(file, SIZE);
        utimesSync(file, PAST, PAST);
        const asked = ask();
        await pause(whole * [0.1, 0.3, 0.5][i % 3]!);
        appendFileSync(file, "more\n");
        const says = String(await asked);
        expect([before, after]).toContain(says);
        judged += says === after ? 1 : 0;
      }
      expect(judged, "calls the change fell in").toBe(3);
    }
  });

  // real wait: the change is to come while another thread reads, which nothing here tells
  const pause = (ms: number) => new Promise((done) => setTimeout(done, Math.min(2 ** 31 - 1, Math.ceil(ms))));

  /** The milliseconds `ask` takes. */
  function took(ask: () => unknown): number {
    const from = performance.now();
    ask();
    return performance.now() - from;
  }

  // The waits are parts of a measured call, to fall in its first read of the file and in its second. One that a busy
  // machine has fall elsewhere finds an answer as right, though it proves less.

  it("changes() pairs it by one state of it", async () => {
    const size = 2 << 20;
    const dir = cases.repo({ old: Buffer.alloc(size, "a line\n") });
    const repository = cases.repository(dir);
    unlinkSync(`${dir}/old`);
    writeFileSync(`${dir}/big`, "");
    cases.git(dir, "add", "--intent-to-add", "big");
    const change = () => writeFileSync(`${dir}/big`, Buffer.alloc(size + 7, "a line\n"));
    change();
    expect(await cases.expectChanges(dir, undefined, { renames: true })).toEqual([" R big", "old"]);
    const whole = took(() => repository.changesSync({ renames: true }));
    for (const part of [0.1, 0.4, 0.6, 0.8]) {
      change();
      const asked = repository.changes({ renames: true });
      await pause(whole * part);
      appendFileSync(`${dir}/big`, "more\n");
      expect((await asked)?.toString()).toBe(" R big\0old\0");
    }
  });

  it("diff() tells the lines of one state of it", async () => {
    const size = 2 << 20; // the waits are parts of the call, 5% apart: any size whose call is some 20 timer steps
    const dir = large(size).dir;
    const repository = cases.repository(dir);
    const texts = { a: "2\n", big: Buffer.alloc(size, "another\n") };
    cases.puts(dir, texts);
    const before = await cases.expectDiff(dir, { format: "numstat" });
    const whole = took(() => repository.diffSync({ format: "numstat" }));
    // Each is looked at, then read once all are. Told as a change: another size at the read than at the look, and past
    // 64 KiB any change of its stat within the read; one rewritten between the two in its size is counted as it then is
    for (const [name, parts] of [
      ["a", [0.1, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.7]],
      ["big", [0.1, 0.35, 0.45]],
    ] as const) {
      appendFileSync(`${dir}/${name}`, "more\nlines\n");
      const after = await cases.expectDiff(dir, { format: "numstat" });
      expect(after).not.toBe(before);
      for (const part of parts) {
        writeFileSync(`${dir}/${name}`, texts[name]);
        const asked = repository.diff({ format: "numstat" });
        await pause(whole * part);
        appendFileSync(`${dir}/${name}`, "more\nlines\n");
        expect([before, after]).toContain((await asked)?.toString());
      }
      writeFileSync(`${dir}/${name}`, texts[name]);
    }
  });

  // A filter's program makes the change: git asks it of a file added with --intent-to-add once it counts the lines, and
  // GitRepository after its look at the files no program is asked of, before it reads any for its lines
  it.skipIf(process.platform === "win32").each([
    ["longer", "2\n3\n", "printf '4\\n' >>a", "3\t1\ta\x001\t0\tz.x\0"],
    ["shorter", "2\n3\n", "printf '2\\n' >a", "1\t1\ta\x001\t0\tz.x\0"],
    ["another of its size", "2\n3\n", "printf '\\n\\n\\n\\n' >a", "4\t1\ta\x001\t0\tz.x\0"],
    ["a link to a file of its size", "2\n3\n", "rm a && ln -s four a", "1\t1\ta\x001\t0\tz.x\0"],
    ["gone", "2\n3\n", "rm a", "0\t1\ta\x001\t0\tz.x\0"],
    ["gone, empty before", "", "rm a", "0\t1\ta\x001\t0\tz.x\0"],
    ["a link to a file, empty before", "", "rm a && ln -s four a", "1\t1\ta\x001\t0\tz.x\0"],
    ["a link to an empty file, empty before", "", "rm a && ln -s none a", "1\t1\ta\x001\t0\tz.x\0"],
  ])("diff() counts a file made %s between its look at it and its read", async (_title, text, change, counts) => {
    const dir = cases.repo({ a: "1\n", four: "5\n6\n", none: "", ".gitattributes": "*.x filter=x\n" });
    cases.git(dir, "config", "filter.x.clean", `if [ -e .git/go ]; then rm .git/go; ${change}; fi; cat`);
    cases.puts(dir, { "z.x": "z\n" });
    cases.git(dir, "add", "--intent-to-add", "z.x");
    cases.puts(dir, { a: text, ".git/go": "" });
    expect(cases.repository(dir).diffSync({ format: "numstat" })?.toString()).toBe(counts);
    expect(existsSync(`${dir}/.git/go`), "the change is still to come").toBe(false);
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe(counts);
  });

  // git, which read e empty for its id, prints that id and counts no line: here too both are of one content
  it.skipIf(process.platform === "win32")(
    "diff() shows the id of the content it counts, of an empty added file filled since it was named",
    () => {
      const dir = cases.repo({ old: "1\n2\n3\n", ".gitattributes": "*.x filter=x\n" });
      const fills = "if [ -e .git/go ]; then rm .git/go; printf '1\\n2\\n' >e; fi; cat";
      cases.git(dir, "config", "filter.x.clean", fills);
      cases.puts(dir, { e: "", "z.x": "z\n" });
      cases.git(dir, "add", "--intent-to-add", "e", "z.x");
      unlinkSync(`${dir}/old`);
      cases.puts(dir, { ".git/go": "" });
      const text = cases.repository(dir).diffSync({ format: "raw-numstat", renames: true })?.toString();
      expect(existsSync(`${dir}/.git/go`), "the change is still to come").toBe(false);
      expect(text).toContain(` ${cases.git(dir, "hash-object", "e")} A\0e\0`);
      expect(text).toContain("\x002\t0\te\0");
    },
  );
});
