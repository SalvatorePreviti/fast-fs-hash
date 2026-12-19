import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const isWindows = process.platform === "win32";

const cases = new GitCases("git-cases-filters");

afterAll(() => cases.clean());

/**
 * A long-running filter that upper-cases each file, but for the one named `b`, where it does as its mode says. It
 * writes to the log a line at its start, one per file and one at its end.
 */
const PROCESS = `
  const { appendFileSync, readSync, writeSync } = require("node:fs");
  const mode = process.argv[2];
  const tell = (what) => appendFileSync(process.env.FILTER_LOG, JSON.stringify({ ...what, pid: process.pid }) + "\\n");
  const read = (size) => {
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) {
      const got = readSync(0, bytes, at, size - at);
      if (got === 0) {
        tell({ end: true });
        process.exit(0);
      }
      at += got;
    }
    return bytes;
  };
  const list = () => {
    const all = [];
    for (;;) {
      const size = parseInt(read(4).toString(), 16);
      if (size < 4) {
        return all;
      }
      all.push(read(size - 4));
    }
  };
  const write = (bytes) => {
    for (let at = 0; at < bytes.length;) {
      at += writeSync(1, bytes, at);
    }
  };
  const put = (what) => {
    const bytes = Buffer.from(what);
    for (let at = 0; at < bytes.length; at += 65516) {
      const part = bytes.subarray(at, at + 65516);
      write(Buffer.concat([Buffer.from((part.length + 4).toString(16).padStart(4, "0")), part]));
    }
  };
  const end = () => write(Buffer.from("0000"));
  const raw = (text) => write(Buffer.from(text));
  tell({ start: true, cwd: process.cwd(), env: process.env });
  if (mode === "exit") process.exit(3);
  list();
  put(mode === "name" ? "x-server\\n" : "git-filter-server\\n");
  const versions = { v1: ["1"], v22: ["2", "2"], vsp: [" 2"], nov: [] }[mode] || ["2"];
  versions.forEach((version) => put("version=" + version + "\\n"));
  end();
  if (mode !== "eager") list();
  if (mode === "badcap") put("capability=frob\\n");
  if (mode === "junkcap") put("frob\\n");
  if (mode !== "nocap") put("capability=clean\\n");
  end();
  if (mode === "eager") list();
  if (mode === "closeafter") process.exit(0);
  for (;;) {
    const head = list().map(String);
    const name = head[1].slice("pathname=".length, -1);
    const text = Buffer.from(Buffer.concat(list()).toString("latin1").toUpperCase(), "latin1");
    tell({ name });
    const answer = (before, after) => {
      before.forEach((line) => put(line));
      end();
      put(text);
      end();
      after.forEach((line) => put(line));
      end();
    };
    const status = (what) => { put("status=" + what + "\\n"); end(); };
    const ok = ["status=success\\n"];
    const odd = {
      error: () => status("error"),
      abort: () => status("abort"),
      weird: () => status("frob"),
      none: () => end(),
      "late-error": () => answer(ok, ["status=error\\n"]),
      "late-abort": () => answer(ok, ["status=abort\\n"]),
      "late-ok": () => answer(ok, ok),
      two: () => answer(["status=error\\n", ...ok], []),
      nl: () => answer(["status=success"], []),
      extra: () => answer(["x=1\\n", ...ok, "y\\n"], ["z\\n"]),
      nul: () => answer(["status=success\\0x\\n"], []),
      badlen: () => raw("zzzz"),
      len3: () => raw("0003"),
      delim: () => { put(ok[0]); raw("0001"); put(text); raw("00020001"); },
      empty: () => { put(ok[0]); raw("0004"); put(text); raw("00040004"); },
      closemid: () => { raw("0010stat"); process.exit(0); },
      die: () => process.kill(process.pid, "SIGKILL"),
    }[name === "b" ? mode : ""];
    (odd || (() => answer(ok, [])))();
  }
`;

/** At these git fails, the filter required or not. */
const FATAL_MODES = ["badcap", "badlen", "len3"];

const PROCESS_MODES = [
  "ok",
  "eager",
  "exit",
  "name",
  "v1",
  "v22",
  "vsp",
  "nov",
  "junkcap",
  "nocap",
  "closeafter",
  "error",
  "abort",
  "weird",
  "none",
  "late-error",
  "late-abort",
  "late-ok",
  "two",
  "nl",
  "extra",
  "nul",
  "delim",
  "empty",
  "closemid",
  "die",
  ...FATAL_MODES,
];

describe.skipIf(isWindows)("GitRepository and the programs a filter names", () => {
  const log = `${cases.dir}/log`;
  const script = `${cases.dir}/process.cjs`;
  const env: GitCases["env"] = { ...cases.env, FILTER_LOG: log, GIT_PREFIX: "as/given", LC_ALL: "C" }; // as git's
  const processOf = (mode: string) => `"${process.execPath}" "${script}" ${mode}`;

  interface Told {
    readonly start?: true;
    readonly end?: true;
    readonly name?: string;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly pid: number;
  }

  /** What the programs wrote since it was last asked. */
  const logged = (at = log): Told[] => {
    const lines = readFileSync(at, "utf8").split("\n").slice(0, -1);
    writeFileSync(at, "");
    return lines.map((line) => JSON.parse(line) as Told);
  };
  const startsOf = (told: readonly Told[]) => told.filter((line) => line.start).length;

  const configure = (root: string, config: Readonly<Record<string, string>>) => {
    for (const [key, value] of Object.entries(config)) {
      cases.git(root, "config", key, value);
    }
  };
  /** Gives the file f of `root` a stat git's index has not, as each git diff writes there what it found. */
  const unsettle = (root: string, seconds: number) => utimesSync(`${root}/f`, seconds, seconds);

  /** A repository whose files are all under the filter `x` of that config. */
  const filtered = (config: Readonly<Record<string, string>>, rows: Parameters<GitCases["stage"]>[1]) => {
    const root = cases.init();
    cases.puts(root, { ".git/info/attributes": "* filter=x\n.gitattributes -filter\n" });
    cases.stage(root, rows);
    configure(root, config);
    return root;
  };

  /** A clean filter that upper-cases and writes its start to the log. */
  const COUNTED = `echo '{"start":true,"pid":0}' >>"$FILTER_LOG"; tr a-z A-Z`;

  beforeAll(() => cases.puts(cases.dir, { "process.cjs": PROCESS }));
  beforeEach(() => writeFileSync(log, ""));

  describe.each([
    ["clean", { "filter.x.clean": "tr a-z A-Z" }, ["f", "e", "ti"]],
    ["process", { "filter.x.process": processOf("ok") }, ["f", "t", "a", "i", "e", "ti", "off"]],
    ["process beside a clean", { "filter.x.process": processOf("ok"), "filter.x.clean": "exit 1" }, ["f"]],
  ])("filter.x.%s", (_name, config, folders) => {
    it("is what git makes of a file, before its encoding, its line ends and its ident", async () => {
      const id = "$" + "Id";
      const attributes = {
        f: "",
        t: "text",
        a: "text=auto",
        i: "ident",
        e: "working-tree-encoding=UTF-16",
        ti: "text ident",
        off: "-filter text",
      };
      const contents = {
        word: "abc\n",
        empty: "",
        crlf: "a\r\nb\r\n",
        ident: `a ${id}: x $ b\n`,
        upper: "ABC\n",
        binary: "a\0\r\nb",
        wide: Buffer.from("\u{feff}abc\r\n", "utf16le"),
        // past what a pipe holds and a packet, or its end at a packet's
        long: "0123456789abcde\n".repeat(20_000),
        packet: "x".repeat(65_516),
        over: "x".repeat(65_517),
      };
      const root = cases.init();
      cases.puts(root, {
        ".gitattributes": Object.entries(attributes)
          .map(([name, states]) => `${name}/* filter=x ${states}\n`)
          .join(""),
      });
      const rows = folders.flatMap((folder) =>
        Object.entries(contents).flatMap(([name, content]): [string, string | Buffer, string | Buffer][] => {
          const upper = content.toString("latin1").toUpperCase();
          return [
            [`${folder}/${name}`, Buffer.from(upper, "latin1"), content],
            [`${folder}/${name}-lf`, upper.replaceAll("\r\n", "\n"), content],
            [`${folder}/${name}-id`, upper.replace(/\$ID: X \$/, `${id}$`), content],
            [`${folder}/${name}-raw`, content, content],
          ];
        }),
      );
      cases.stage(root, rows);
      configure(root, { ...config, "core.safecrlf": "false" });
      const found = await cases.expectSame(
        root,
        rows.map(([name]) => name),
        env,
      );
      expect(Math.min(found.clean, found.modified)).toBeGreaterThan(8 * folders.length);
      await cases.expectDiff(root, { format: "numstat" }, { env });
    });

    it("is asked for a file of any name, in a folder, added or renamed", async () => {
      const names = [
        "a b",
        "it's",
        'q"uote',
        "new\nline",
        "\u{e9}",
        "bang!",
        "%f",
        "-dash",
        "$(x)",
        "d/e f",
        "\\",
        "*",
      ];
      const root = filtered(
        config,
        names.flatMap((name): [string, string, string][] => [
          [name, "ABC\n", "abc\n"],
          [`${name}2`, "abc\n", "abc\n"],
        ]),
      );
      const every = names.flatMap((name) => [name, `${name}2`]);
      expect(await cases.expectSame(root, every, env)).toEqual({ clean: names.length, modified: names.length });
      const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
      const unfiltered = ["-c", "filter.x.clean=", "-c", "filter.x.process="];
      cases.puts(root, { old: text.toUpperCase() });
      cases.git(root, ...unfiltered, "add", "old");
      cases.git(root, ...unfiltered, "commit", "-q", "-m", "old");
      rmSync(`${root}/old`);
      cases.puts(root, { "d/new": text });
      for (const format of ["raw-numstat", "hunks"] as const) {
        const listed = await cases.expectDiff(root, { untracked: true, renames: true, format }, { env });
        expect(listed).toContain("old\0d/new");
      }
      cases.git(root, ...unfiltered, "add", "-N", "d/new");
      const changes = await cases.expectChanges(root, undefined, { env, renames: true });
      expect(changes.join()).toContain("R d/new,old");
    });
  });

  it("gives the program's %f the name in the shell's quotes, at each place", async () => {
    const names = ["a b", "it's!", 'q"', "n\nl", "%f", "\\"];
    const root = filtered(
      { "filter.x.clean": "printf '<%%s><%%s>%%%%<%%%%d>f' %f %f; cat >/dev/null" },
      names.map((name): [string, string, string] => [name, `<${name}><${name}>%<%d>f`, "x\n"]),
    );
    expect(await cases.expectSame(root, names, env)).toEqual({ clean: names.length, modified: 0 });
  });

  describe.concurrent.each(["optional", "required"])("a filter that fails, %s", (required) => {
    const names = ["a", "b", "c"];
    const rows = names.map((name): [string, string, string] => [name, `${name.toUpperCase()}\n`, `${name}\n`]);
    const isRequired = { "filter.x.required": String(required === "required") };

    /** Expects git's answers to each question, for no more starts than git's, and gives the changes. */
    const expectAll = async (root: string) => {
      const own = `${root}/.git/log`;
      writeFileSync(own, "");
      const asked = { env: { ...env, FILTER_LOG: own } };
      const repository = cases.repository(root, asked.env);
      const compare = async (what: string, ours: () => unknown, gits: () => Promise<unknown>) => {
        const answer = ours();
        const starts = startsOf(logged(own));
        expect(answer, what).toEqual(await gits());
        expect(starts, `${what}: starts`).toBeLessThanOrEqual(startsOf(logged(own)));
        return answer;
      };
      const status = ["status", "--porcelain", "-z", "-uno", "--no-renames"];
      await compare(
        "diff",
        () => repository.diffSync({ format: "numstat" })?.toString() ?? null,
        () => cases.diff(root, { format: "numstat" }, asked),
      );
      const changes = await compare(
        "changes",
        () => repository.changesSync({ untracked: "no" })?.toString() ?? null,
        async () => (await cases.ask(root, status, asked.env))?.toString() ?? null,
      );
      await compare(
        "status",
        () => repository.statusSync(names.map((name) => `${root}/${name}`)),
        async () => {
          const states: string[] = [];
          for (const name of names) {
            const said = await cases.ask(root, [...status, "--", name], asked.env);
            states.push(said === null ? "unknown" : said.length === 0 ? "clean" : "modified");
          }
          return states;
        },
      );
      return changes;
    };

    it.each(PROCESS_MODES)("by its process: %s", async (mode) => {
      const changes = await expectAll(filtered({ ...isRequired, "filter.x.process": processOf(mode) }, rows));
      if (mode === "ok" || mode === "eager") {
        expect(changes).toBe("");
      } else if (FATAL_MODES.includes(mode)) {
        expect(changes).toBeNull();
      }
    });

    it.each([
      ["exits 3 once it has printed", "tr a-z A-Z; exit 3"],
      ["is ended by a signal", "tr a-z A-Z; kill -9 $$"],
      ["prints nothing", "cat >/dev/null"],
      ["reads nothing", "echo A"],
      ["reads nothing and fails", "exit 1"],
      ["is nowhere on PATH", "no-such-program"],
      ["is nowhere, with an argument", "no-such-program %f"],
      ["is no file", "./no-such-file"],
      ["is a folder", "./d"],
      ["may not be run", "./plain.sh"],
      ["is a script with no first line for it", "./script"],
      ["is a script, by the shell", "./script ''"],
      ["is a program alone", "true"],
    ])("by its clean: one that %s", async (_name, command) => {
      const root = filtered({ ...isRequired, "filter.x.clean": command }, rows);
      cases.puts(root, { "plain.sh": "tr a-z A-Z\n", script: "tr a-z A-Z\n", "dir/f": "" });
      chmodSync(`${root}/script`, 0o755);
      await expectAll(root);
    });
  });

  it("takes a program that stops reading early, and one that prints before it has read all", async () => {
    const root = filtered({}, [["f", "A\n", "0123456789abcde\n".repeat(70_000)]]);
    for (const [i, [command, state]] of (
      [
        ["echo A", "clean"],
        ["head -c 3 >/dev/null; echo A", "clean"],
        ["exec <&-; echo A", "clean"],
        ["cat; echo A", "modified"],
        ["cat; cat %f", "modified"],
      ] as const
    ).entries()) {
      configure(root, { "filter.x.clean": command });
      unsettle(root, 1e9 + i);
      await cases.expectStates(root, { f: state }, { env });
      await cases.expectDiff(root, { format: "numstat" }, { env });
    }
  });

  it("finds a program as git does: on PATH, from the top where relative", async () => {
    const root = filtered({}, [["f", "ABC\n", "abc\n"]]);
    cases.puts(root, {
      "bin/upper": "#!/bin/sh\ntr a-z A-Z\n",
      "s/x": "",
      "none/upper/x": "",
      "not/upper": "exit 1\n",
    });
    chmodSync(`${root}/bin/upper`, 0o755);
    for (const [i, [command, path, state]] of (
      [
        ["upper", `${root}/bin`, "clean"],
        ["upper", "bin", "clean"],
        ["upper", `${root}/none:${root}/not:${root}/bin`, "clean"],
        ["upper", "/nowhere", "modified"],
        ["bin/upper", "/nowhere", "clean"],
        [`${root}/bin/upper`, "/nowhere", "clean"],
      ] as const
    ).entries()) {
      configure(root, { "filter.x.clean": command });
      for (const folder of ["", "/s"]) {
        unsettle(root, 1e9 + i * 4 + folder.length);
        const asked = { env: { ...env, PATH: `${path}:${env.PATH}` }, root: `${root}${folder}` };
        await cases.expectStates(root, { f: state }, asked);
      }
    }
  });

  it("gives a program git's folder and environment", async () => {
    const config = { "filter.x.process": processOf("ok") };
    const root = filtered(config, [["d/f", "ABC\n", "abc\n"]]);
    const linked = `${cases.dir}/linked`;
    cases.git(root, "worktree", "add", "-q", "--no-checkout", linked);
    cases.git(linked, "read-tree", "HEAD");
    cases.puts(linked, { "d/f": "abd\n" });
    const inner = cases.repo({ g: "a\n" });
    cases.git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
    cases.git(root, "commit", "-q", "-m", "sub");
    cases.puts(`${root}/.git/modules/sub`, { "info/attributes": "* filter=x\n" });
    configure(`${root}/sub`, config);
    cases.puts(root, { "sub/g": "b\n" });

    /** What each program was given, but for what a shell sets and what asks git itself to write no index. */
    const seen = () =>
      logged()
        .flatMap(({ cwd, env: given }) => {
          if (given === undefined) {
            return [];
          }
          const own = /^(?:_|SHLVL|PWD|OLDPWD|GIT_OPTIONAL_LOCKS)$/;
          const rest = Object.entries(given).filter(([name]) => !own.test(name));
          // The git that git starts in a submodule puts its folder on PATH once more
          const path = given.PATH!.replace(/^([^:]+:)\1/, "$1");
          rest.splice(
            rest.findIndex(([name]) => name === "PATH"),
            1,
            ["PATH", path],
          );
          return [JSON.stringify([cwd, rest.sort(([a], [b]) => (a < b ? -1 : 1))], null, 1)];
        })
        .sort(); // a submodule's program beside the superproject's
    for (const [folder, more] of [
      [root, {}],
      [`${root}/d`, { EXTRA: "a=b\nc" }],
      [linked, {}],
      [`${linked}/d`, {}],
      [`${root}/sub`, {}],
      [root, { GIT_DIR: ".git" }],
      [root, { GIT_DIR: `${root}/.git` }],
      [cases.dir, { GIT_DIR: `${root}/.git`, GIT_WORK_TREE: root }],
      [root, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c", GIT_INDEX_FILE: ".git/index" }],
    ] as const) {
      const own = { ...env, ...more };
      logged();
      const listed = cases.repository(folder, own).changesSync({ untracked: "no", renames: false });
      const ours = seen();
      const says = await cases.ask(folder, ["status", "--porcelain", "-z", "-uno", "--no-renames"], own);
      expect(listed?.toString(), folder).toEqual(says?.toString());
      expect(ours, `${folder} ${JSON.stringify(more)}`).toEqual(seen());
      const alone = folder.startsWith(linked) || folder.endsWith("/sub"); // else the submodule's program too
      expect(ours).toHaveLength(alone ? 1 : 2);
    }
  });

  it("starts none where the stat tells, or the size, and one process for a call's files", async () => {
    const rows = Array.from({ length: 12 }, (_, i): [string, string, string] => [`f${i}`, "ABC\n", "abc\n"]);
    const root = filtered({ "filter.x.process": processOf("ok") }, rows);
    const paths = rows.map(([name]) => `${root}/${name}`);
    const repository = cases.repository(root, env);
    const status = ["status", "--porcelain", "-z", "-uno"];
    const ask = async (question: () => unknown) => {
      logged();
      const answer = await question();
      const told = logged();
      return [String(answer), startsOf(told), told.filter((line) => line.name !== undefined).length];
    };
    const states = (changed: string) => paths.map((path) => (path.endsWith(changed) ? "modified" : "clean")).join();
    expect(await ask(() => repository.status(paths))).toEqual([states("none"), 1, 12]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual(["", 1, 12]);
    expect(await ask(() => repository.diff({ format: "numstat" }))).toEqual(["", 1, 12]);
    const others = () => [
      repository.trackedSync(),
      repository.attributeSync(paths, "filter"),
      repository.untrackedSync(),
    ];
    expect((await ask(others)).slice(1)).toEqual([0, 0]);

    cases.puts(root, { f3: "abd\n" });
    expect(await ask(() => repository.diff({ format: "numstat" })), "asked once").toEqual(["1\t1\tf3\0", 1, 12]);

    cases.puts(root, { f3: "abc\n" });
    const past = new Date(1e12);
    paths.forEach((path) => utimesSync(path, past, past));
    await cases.ask(root, ["update-index", "--refresh"], env);
    expect(await ask(() => cases.ask(root, status, env)), "git, its index up to date").toEqual(["", 0, 0]);
    expect(await ask(() => repository.status(paths))).toEqual([states("none"), 0, 0]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual(["", 0, 0]);
    expect(await ask(() => repository.diff({ format: "numstat" }))).toEqual(["", 0, 0]);

    cases.puts(root, { f3: "abcd\n" });
    expect(await ask(() => cases.ask(root, status, env)), "git, at another size").toEqual([" M f3\0", 0, 0]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual([" M f3\0", 0, 0]);
    expect(await ask(() => repository.status(paths))).toEqual([states("f3"), 1, 1]);
  });

  it("gives a program no file descriptor but its own three, another program's pipes open too", async () => {
    const root = filtered({ "filter.x.process": processOf("ok"), "filter.y.clean": "cat; ls /dev/fd >.git/fds" }, [
      ["a", "ABC\n", "abc\n"],
      ["f", "ABC\n", "abc\n"],
    ]);
    cases.puts(root, { ".git/info/attributes": "a filter=x\nf filter=y\n" });
    expect(await cases.repository(root, env).changes()).not.toBeNull();
    expect(startsOf(logged()), "the process beside it").toBe(1);
    const open = readFileSync(`${root}/.git/fds`, "utf8");
    spawnSync("/bin/sh", ["-c", "ls /dev/fd >.git/fds"], { cwd: root, stdio: "ignore" }); // those ls itself opens among them
    expect(open).toBe(readFileSync(`${root}/.git/fds`, "utf8"));
  });

  it("asks again for a file that changes while its program runs", async () => {
    const once = "tr a-z A-Z; [ -e .git/once ] || { : >.git/once; echo abc >f; }";
    const root = filtered({ "filter.x.clean": once }, [["f", "ABC\n", "xyz\n"]]);
    expect(await cases.repository(root, env).status([`${root}/f`])).toEqual(["clean"]);
    expect(await cases.states(root, ["f"], false, env)).toEqual(["clean"]);
  });

  it("takes an empty file for an empty one, whatever its filter makes of it, where git diff does", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    const root = filtered({ "filter.x.clean": 'cat; i=0; while [ $i -lt 20 ]; do echo "line $i"; i=$((i+1)); done' }, [
      ["empty", "", ""],
      ["full", text, ""],
      ["other", "a\n", ""],
    ]);
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M empty", " M other"]);
    await cases.expectStates(root, { empty: "clean", full: "modified", other: "modified" }, { env });
    for (const format of ["raw", "numstat", "hunks"] as const) {
      expect(await cases.expectDiff(root, { format }, { env }), format).not.toContain("empty");
    }
  });

  it("names an empty file staged empty by its id where git diff HEAD does, its stat the same but for nanoseconds", async () => {
    const root = filtered({ "filter.x.clean": "exit 1" }, [["f", "A\n", "A\n"]]);
    utimesSync(`${root}/f`, 1e9, 1e9);
    cases.puts(root, { f: "" });
    cases.git(root, "-c", "filter.x.clean=", "-c", "core.trustctime=false", "add", "f");
    cases.git(root, "config", "core.checkStat", "minimal");
    const mtimeMs = statSync(`${root}/f`).mtimeMs;
    const second = Math.floor(mtimeMs / 1000);
    utimesSync(`${root}/f`, second, second + (mtimeMs / 1000 - second) / 2);
    const listed = await cases.expectDiff(root, { from: "HEAD" }, { env });
    expect(listed).toContain("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 M");
  });

  it("asks a program in git's order, which tells what it takes as it is once that gave up", async () => {
    const listed: (string | null)[] = [];
    for (const touched of ["a", "b", "c"]) {
      const upper = { "filter.x.clean": "tr a-z A-Z" };
      const root = cases.init();
      cases.puts(root, { ".git/info/attributes": "* filter=x\n", a: "abc\n", b: "abc\n", c: "abc\n" });
      configure(root, upper);
      cases.git(root, "add", "a", "b", "c");
      cases.git(root, "commit", "-q", "-m", "c");
      configure(root, { "filter.x.process": processOf("abort") });
      utimesSync(`${root}/${touched}`, 1e9, 1e9);
      // older than the files, whose stat then does not settle them
      const older = () => utimesSync(`${root}/.git/index`, 11e8, 11e8);
      older();
      const changes = await cases.expectChanges(root, undefined, { env });
      expect(changes, "git status").toEqual([" M b", " M c"]);
      older();
      listed.push(await cases.expectDiff(root, { format: "name-only" }, { env }));
    }
    expect(listed).toEqual(["a\0b\0c\0", "b\0", "b\0c\0"]);

    // One it called changed is compared again: as it is, once the program gave up at a file of another size.
    const root = cases.repo({ b: "abc\n", z: "abc\n" });
    cases.puts(root, { ".git/info/attributes": "* filter=x\n", b: "of another size\n" });
    configure(root, { "filter.x.process": processOf("abort") });
    utimesSync(`${root}/.git/index`, 11e8, 11e8);
    expect(await cases.expectDiff(root, { format: "name-only" }, { env })).toBe("b\0");

    // git status compares again only those of the index's stat, as it refreshed that first.
    const twice = cases.repo({ a: "abc\n", b: "abc\n", t: "abc\n" });
    cases.puts(twice, { ".git/info/attributes": "* filter=x\n" });
    configure(twice, { "filter.x.process": processOf("abort") });
    utimesSync(`${twice}/.git/index`, 11e8, 11e8);
    const reading = { env: { ...env, GIT_OPTIONAL_LOCKS: "0" } };
    expect(await cases.expectChanges(twice, undefined, reading)).toEqual([]);
  });

  it("asks git diff's counts last, for a file whose mode changed too, after every comparison", async () => {
    for (const touched of ["a", "b", "c"]) {
      const root = cases.repo({ a: "A\nB\n", b: "A\nB\n", c: "A\nB\n" });
      cases.puts(root, { ".git/info/attributes": "* filter=x\n", a: "a\nb\nc\n", b: "a\nb\nc\n", c: "a\nb\nc\n" });
      chmodSync(`${root}/${touched}`, 0o755);
      configure(root, { "filter.x.process": processOf("abort") });
      expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toContain("\tb\0");
    }
  });

  it("starts none for a file rewritten in the second the index recorded, as git, which compares whole seconds", async () => {
    const root = cases.repo({ f: "abc\n" });
    const mtimeMs = statSync(`${root}/f`).mtimeMs;
    const second = Math.floor(mtimeMs / 1000);
    cases.puts(root, { ".git/info/attributes": "* filter=x\n", f: "xyz\n" });
    configure(root, { "filter.x.clean": COUNTED, "core.checkStat": "minimal", "core.trustctime": "false" });
    utimesSync(`${root}/f`, second, second + (mtimeMs / 1000 - second) / 2);
    utimesSync(`${root}/.git/index`, second + 5, second + 5);
    logged();
    expect(cases.repository(root, env).statusSync([`${root}/f`])).toEqual(["clean"]);
    expect(cases.repository(root, env).changesSync()?.toString()).toBe("");
    expect(startsOf(logged()), "ours").toBe(0);
    expect(await cases.states(root, ["f"], false, env)).toEqual(["clean"]);
    expect(startsOf(logged()), "git's").toBe(0);
  });

  it.each([
    ["clean", { "filter.x.clean": "exit 1", "filter.x.required": "true" }],
    ["process", { "filter.x.process": processOf("badlen") }],
  ])("has no counts of an empty file its %s fails at, which git asks for its id alone", async (_name, config) => {
    const root = cases.repo({ b: "ABC\n" });
    cases.puts(root, { ".git/info/attributes": "* filter=x\n", b: "" });
    configure(root, config);
    expect(await cases.expectDiff(root, { format: "raw" }, { env })).toContain("M\0b");
    expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBeNull();
    configure(root, { "filter.x.clean": "cat", "filter.x.process": "" });
    cases.git(root, "config", "--unset", "filter.x.process");
    expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBe("0\t1\tb\0");
    // of an entry as empty git asks whatever is listed
    const empty = cases.repo({ b: "" });
    cases.puts(empty, { ".git/info/attributes": "* filter=x\n" });
    configure(empty, config);
    utimesSync(`${empty}/b`, 1e9, 1e9);
    expect(await cases.expectDiff(empty, { format: "raw" }, { env })).toBeNull();
    expect(cases.repository(empty, env).statusSync([`${empty}/b`])).toEqual(["unknown"]);
    expect(await cases.states(empty, ["b"], false, env)).toBeNull();
    // but for one the index recorded of another size
    const other = cases.repo({ b: "" });
    cases.puts(other, { ".git/info/attributes": "* filter=x\n", b: "ABC\n" });
    cases.git(other, "-c", "filter.x.clean=true", "add", "b");
    configure(other, config);
    cases.puts(other, { b: "" });
    utimesSync(`${other}/.git/index`, 1e9, 1e9);
    await cases.expectStates(other, { b: "clean" }, { env });
  });

  it("compares what a filter makes of a file with the blob another replaces, and starts none for what is staged", async () => {
    const root = cases.repo({ f: "ABC\n" });
    const id = cases.git(root, "rev-parse", "HEAD:f").trim();
    cases.puts(root, { ".git/info/attributes": "* filter=x\n", other: "xyz\n" });
    cases.git(root, "replace", id, cases.git(root, "hash-object", "-w", "--no-filters", "other").trim());
    configure(root, { "filter.x.clean": `${COUNTED}; tr a-z A-Z` });
    for (const [text, state] of [
      ["abc\n", "modified"],
      ["xyz\n", "modified"],
    ] as const) {
      cases.puts(root, { f: text });
      utimesSync(`${root}/f`, 1e9, 1e9);
      await cases.expectStates(root, { f: state }, { env });
      expect(await cases.expectDiff(root, { format: "raw" }, { env })).toContain("M\0f");
      logged();
      await cases.expectDiff(root, { to: { index: true }, format: "numstat" }, { env });
      expect(startsOf(logged()), "what is staged").toBe(0);
    }
    configure(root, { "filter.x.clean": "echo xyz" });
    await cases.expectStates(root, { f: "clean" }, { env });
    expect(await cases.expectDiff(root, { format: "raw" }, { env })).toBe("");
  });

  it("asks a program of a file of another size where git diff compares it, and not where it was staged as new", async () => {
    const root = filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]);
    const past = new Date(1e12);
    cases.puts(root, { new: "N\n" });
    cases.git(root, "-c", "filter.x.clean=", "add", "new");
    utimesSync(`${root}/f`, past, past);
    cases.git(root, "update-index", "--refresh", "f");
    cases.puts(root, { new: "longer\n", f: "abcabc\n" });
    const repository = cases.repository(root, env);
    for (const [format, starts] of [
      ["name-status", 1],
      ["numstat", 2],
    ] as const) {
      logged();
      const listed = repository.diffSync({ format })?.toString();
      expect(startsOf(logged()), format).toBe(starts);
      expect(listed).toBe(await cases.diff(root, { format }, { env }));
      expect(startsOf(logged()), `git's, ${format}`).toBeGreaterThanOrEqual(starts);
    }
  });

  it("starts none for another user's repository, nor with `filters` false", async () => {
    const root = filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]);
    const asked = async (repository: GitRepository) => [
      await repository.status([`${root}/f`]),
      (await repository.changes({ untracked: "no" }))?.toString(),
      repository.diffSync()?.toString(),
      startsOf(logged()),
    ];
    const none = [["unknown"], undefined, undefined, 0];
    const other = { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
    expect(await asked(cases.repository(root, other)), "another user's").toEqual(none);
    expect(await cases.ask(root, ["status"], other)).toBeNull();
    const off = new GitRepository({ root, env, filters: false });
    expect(await asked(off), "off").toEqual(none);
    off.clear();
    expect(await asked(off), "off, cleared").toEqual(none);
    const byDefault = new GitRepository({ root, env, filters: undefined });
    expect(await asked(byDefault), "by default").toEqual([["clean"], "", "", 3]);
  });

  it("finds the filter in every home of git's config, and sees it change on a kept object", async () => {
    const root = filtered({}, [["f", "ABC\n", "abc\n"]]);
    const text = `[filter "x"]\n\tclean = tr a-z A-Z\n`;
    cases.puts(cases.dir, { "a-config": text });
    for (const more of [
      { GIT_CONFIG_GLOBAL: `${cases.dir}/a-config` },
      { GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_SYSTEM: `${cases.dir}/a-config` },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "filter.x.clean", GIT_CONFIG_VALUE_0: "tr a-z A-Z" },
      { GIT_CONFIG_PARAMETERS: "'filter.x.clean'='tr a-z A-Z'" },
    ]) {
      await cases.expectStates(root, { f: "clean" }, { env: { ...env, ...more } });
    }
    const repository = cases.repository(root, env);
    const steps: [change: () => void, state: string][] = [
      [() => {}, "modified"],
      [() => configure(root, { "include.path": `${cases.dir}/a-config` }), "clean"],
      [() => cases.git(root, "config", "--unset", "include.path"), "modified"],
      [() => configure(root, { "extensions.worktreeConfig": "true" }), "modified"],
      [() => appendFileSync(`${root}/.git/config.worktree`, text), "clean"],
      [() => configure(root, { "filter.x.process": "" }), "modified"],
      [() => cases.git(root, "config", "--unset", "filter.x.process"), "clean"],
      [() => cases.puts(root, { ".gitattributes": "f filter=y\n", ".git/info/attributes": "" }), "modified"],
      [() => cases.puts(root, { ".gitattributes": "f filter=x\n" }), "clean"],
      [() => cases.puts(root, { f: "abd\n" }), "modified"],
    ];
    for (const [i, [change, state]] of steps.entries()) {
      change();
      unsettle(root, 1e9 + i);
      expect(repository.statusSync([`${root}/f`]), String(change)).toEqual([state]);
      expect(await cases.diff(root, { format: "name-only" }, { env }), String(change)).toBe(
        state === "clean" ? "" : "f\0",
      );
    }
  });

  it("answers calls at once, each with its own program, which ends with it", async () => {
    const rows = ["abc\n", "abd\n"].flatMap((text, i) =>
      ["a", "b", "c"].map((name): [string, string, string] => [`${name}${i}`, "ABC\n", text]),
    );
    const root = filtered({ "filter.x.process": processOf("ok") }, rows);
    const repository = cases.repository(root, env);
    const run = async () => {
      const beside = cases.ask(root, ["version"], env); // a child of Node's
      const listed = (await repository.changes({ untracked: "no" }))?.toString();
      expect(await beside).not.toBeNull();
      return listed;
    };
    const answers = await Promise.all(Array.from({ length: 8 }, run));
    expect(answers).toEqual(Array.from({ length: 8 }, () => " M a1\0 M b1\0 M c1\0"));
    const told = logged();
    const pids = told.flatMap((line) => (line.start ? line.pid : []));
    expect([pids.length, told.filter((line) => line.end).length]).toEqual([8, 8]);
    const alive = pids.filter((pid) => {
      try {
        return process.kill(pid, 0); // true of a zombie too
      } catch {
        return false;
      }
    });
    expect(alive).toEqual([]);
  });

  it("outlives a program that reads nothing, where SIGPIPE ends the process, and passes its stderr on", () => {
    const root = filtered({ "filter.x.clean": "echo said >&2; exec <&-; echo A" }, [
      ["f", "A\n", "0123456789abcde\n".repeat(70_000)],
    ]);
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const args = JSON.stringify({ mode: "git-filter-pipe", dir: root, name: "f" });
    const child = spawnSync(process.execPath, [helper, args], { encoding: "utf8", env, timeout: 20_000 });
    expect([child.signal, child.stdout, child.stderr]).toEqual([null, '[["clean"],["clean"]]\n', "said\nsaid\n"]);
  });

  it("reads a program's environment as the first is needed, and again after clear()", async () => {
    const root = filtered({ "filter.x.clean": '[ "$CASE" = upper ] && tr a-z A-Z || cat' }, [["f", "ABC\n", "abc\n"]]);
    const given = { ...env, CASE: "none" };
    const repository = cases.repository(root, given);
    const file = [`${root}/f`];
    given.CASE = "upper";
    expect(await Promise.all([repository.status(file), repository.status(file)])).toEqual([["clean"], ["clean"]]);
    given.CASE = "none";
    const underWay = repository.status(file);
    repository.clear();
    expect(await underWay).toEqual(["clean"]);
    expect(repository.statusSync(file)).toEqual(["modified"]);
  });

  it("gives a program a worker's own environment", async () => {
    const root = filtered({ "filter.x.clean": 'cat >/dev/null; printf "$FROM_WORKER"' }, [["f", "its own", "x\n"]]);
    const code = `
      process.env.FROM_WORKER = "its own";
      import(${JSON.stringify(import.meta.resolve("fast-fs-hash"))}).then(({ GitRepository }) => {
        const repository = new GitRepository({ root: ${JSON.stringify(root)} });
        const states = repository.statusSync([${JSON.stringify(`${root}/f`)}]);
        require("node:worker_threads").parentPort.postMessage(states);
      });
    `;
    const worker = new Worker(code, { eval: true, env });
    const told = await new Promise((done, failed) => worker.once("message", done).once("error", failed));
    await worker.terminate();
    expect(told).toEqual(["clean"]);
  });

  it("has no answer for a submodule where a required filter fails, and one for the file beside", async () => {
    const inner = cases.repo({ g: "a\n" });
    const root = cases.repo({ f: "a\n" });
    cases.git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
    cases.git(root, "commit", "-q", "-m", "sub");
    cases.puts(`${root}/.git/modules/sub`, { "info/attributes": "* filter=x\n" });
    cases.puts(root, { "sub/g": "b\n", f: "b\n" });
    configure(`${root}/sub`, { "filter.x.clean": "tr a-z A-Z", "filter.x.required": "true" });
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M f", " M sub"]);
    configure(`${root}/sub`, { "filter.x.clean": "exit 1" });
    cases.failure = "";
    await cases.expectChanges(root, undefined, { env });
    expect(cases.failure).toContain("clean filter 'x' failed");
    const states = cases.repository(root, env).statusSync([`${root}/sub`, `${root}/f`]);
    expect(states).toEqual(["unknown", "modified"]);
  });
});

it.runIf(isWindows)("starts no filter's program on Windows", () => {
  const root = cases.repo({ f: "ABC\n" });
  cases.git(root, "config", "filter.x.clean", "tr a-z A-Z");
  cases.puts(root, { ".gitattributes": "f filter=x\n", f: "abc\n" });
  expect(cases.repository(root).statusSync([`${root}/f`])).toEqual(["unknown"]);
});
