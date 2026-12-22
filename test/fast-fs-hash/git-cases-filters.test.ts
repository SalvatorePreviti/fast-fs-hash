import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { type GitDiffOptions, GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const isWindows = process.platform === "win32";

const cases = new GitCases("git-cases-filters");

afterAll(() => cases.clean());

/**
 * A long-running filter that upper-cases each file, but for the one named `b`, where it does as its mode says. It
 * writes to the log, where there is one, a line at its start, one per file and one at its end.
 */
const PROCESS = `
  const { appendFileSync, readSync, writeSync } = require("node:fs");
  const mode = process.argv[2];
  const log = process.env.FILTER_LOG;
  const tell = (what) => log && appendFileSync(log, JSON.stringify({ ...what, pid: process.pid }) + "\\n");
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
  const script = cases.shared("process", () => {
    cases.puts(cases.dir, { "process.cjs": PROCESS });
    return `${cases.dir}/process.cjs`;
  });
  /** What git says under it in a kept fixture is kept. */
  const env: GitCases["env"] = {
    ...cases.env,
    FILTER_NODE: process.execPath, // by variables, so that no fixture names a file outside of it
    FILTER_PROCESS: script,
    GIT_PREFIX: "as/given", // as git's
    LC_ALL: "C",
  };
  /** With the log of this run, whose name has git asked at each: for the rows that tell which programs are started. */
  const logging: GitCases["env"] = { ...env, FILTER_LOG: log };
  const processOf = (mode: string) => `"$FILTER_NODE" "$FILTER_PROCESS" ${mode}`;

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

  /** The section of a config that has the filter `x` clean by `command`. */
  const cleanBy = (command: string) => `[filter "x"]\n\tclean = ${JSON.stringify(command)}\n`;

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
      const root = cases.kept(() => {
        const root = cases.init();
        cases.puts(root, {
          ".gitattributes": Object.entries(attributes)
            .map(([name, states]) => `${name}/* filter=x ${states}\n`)
            .join(""),
        });
        cases.stage(root, rows);
        configure(root, { ...config, "core.safecrlf": "false" });
        return root;
      });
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
      const every = names.flatMap((name) => [name, `${name}2`]);
      const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
      const unfiltered = ["-c", "filter.x.clean=", "-c", "filter.x.process="];
      const make = () =>
        filtered(
          config,
          every.map((name): [string, string, string] => [name, name.endsWith("2") ? "abc\n" : "ABC\n", "abc\n"]),
        );
      const makeMoved = () => {
        const root = make();
        cases.puts(root, { old: text.toUpperCase() });
        cases.git(root, ...unfiltered, "add", "old");
        cases.git(root, ...unfiltered, "commit", "-q", "-m", "old");
        rmSync(`${root}/old`);
        cases.puts(root, { "d/new": text });
        return root;
      };
      const { root, moved, added } = cases.kept(() => {
        const added = makeMoved();
        cases.git(added, ...unfiltered, "add", "-N", "d/new");
        return { root: make(), moved: makeMoved(), added };
      });
      expect(await cases.expectSame(root, every, env)).toEqual({ clean: names.length, modified: names.length });
      for (const format of ["raw-numstat", "hunks"] as const) {
        const listed = await cases.expectDiff(moved, { untracked: true, renames: true, format }, { env });
        expect(listed).toContain("old\0d/new");
      }
      const changes = await cases.expectChanges(added, undefined, { env, renames: true });
      expect(changes.join()).toContain("R d/new,old");
    });
  });

  it("gives the program's %f the name in the shell's quotes, at each place", async () => {
    const names = ["a b", "it's!", 'q"', "n\nl", "%f", "\\"];
    const root = cases.kept(() =>
      filtered(
        { "filter.x.clean": "printf '<%%s><%%s>%%%%<%%%%d>f' %f %f; cat >/dev/null" },
        names.map((name): [string, string, string] => [name, `<${name}><${name}>%<%d>f`, "x\n"]),
      ),
    );
    expect(await cases.expectSame(root, names, env)).toEqual({ clean: names.length, modified: 0 });
  });

  describe.concurrent.each(["optional", "required"])("a filter that fails, %s", (required) => {
    const names = ["a", "b", "c"];
    const rows = names.map((name): [string, string, string] => [name, `${name.toUpperCase()}\n`, `${name}\n`]);
    const isRequired = { "filter.x.required": String(required === "required") };

    let logs = 0;

    /** Expects git's answers to each question, for no more starts than git's, and gives the changes: under the filter
     *  `x` of that config, which the environment gives, in the one repository of all these rows. */
    const expectAll = async (config: Readonly<Record<string, string>>) => {
      const root = cases.shared("failing", () => {
        const root = filtered({}, rows);
        cases.puts(root, { "plain.sh": "tr a-z A-Z\n", script: "tr a-z A-Z\n", "dir/f": "" });
        chmodSync(`${root}/script`, 0o755);
        return root;
      });
      const own = `${log}-${required}-${logs++}`;
      writeFileSync(own, "");
      const given = Object.entries({ ...isRequired, ...config });
      const asked = {
        env: {
          ...logging,
          FILTER_LOG: own,
          GIT_CONFIG_COUNT: String(given.length),
          ...Object.fromEntries(given.map(([key], i) => [`GIT_CONFIG_KEY_${i}`, key])),
          ...Object.fromEntries(given.map(([, value], i) => [`GIT_CONFIG_VALUE_${i}`, value])),
        },
      };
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
      const changes = await expectAll({ "filter.x.process": processOf(mode) });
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
      ["is a folder", "./dir"],
      ["may not be run", "./plain.sh"],
      ["is a script with no first line for it", "./script"],
      ["is a script, by the shell", "./script ''"],
      ["is a program alone", "true"],
    ])("by its clean: one that %s", async (_name, command) => {
      await expectAll({ "filter.x.clean": command });
    });
  });

  it("takes a program that stops reading early, and one that prints before it has read all", async () => {
    const root = cases.copied(cases.kept(() => filtered({}, [["f", "A\n", "0123456789abcde\n".repeat(70_000)]])));
    const config = readFileSync(`${root}/.git/config`, "utf8");
    for (const [i, [command, state]] of (
      [
        ["echo A", "clean"],
        ["head -c 3 >/dev/null; echo A", "clean"],
        ["exec <&-; echo A", "clean"],
        ["cat; echo A", "modified"],
        ["cat; cat %f", "modified"],
      ] as const
    ).entries()) {
      writeFileSync(`${root}/.git/config`, config + cleanBy(command));
      unsettle(root, 1e9 + i);
      await cases.keepAnswers(async () => {
        await cases.expectStates(root, { f: state }, { env });
        await cases.expectDiff(root, { format: "numstat" }, { env });
      });
    }
  });

  it("finds a program as git does: on PATH, from the top where relative", async () => {
    const root = cases.copied(
      cases.kept(() => {
        const root = filtered({}, [["f", "ABC\n", "abc\n"]]);
        cases.puts(root, {
          "bin/upper": "#!/bin/sh\ntr a-z A-Z\n",
          "s/x": "",
          "none/upper/x": "",
          "not/upper": "exit 1\n",
        });
        chmodSync(`${root}/bin/upper`, 0o755);
        return root;
      }),
    );
    const config = readFileSync(`${root}/.git/config`, "utf8");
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
      writeFileSync(`${root}/.git/config`, config + cleanBy(command));
      for (const folder of ["", "/s"]) {
        unsettle(root, 1e9 + i * 4 + folder.length);
        const asked = { env: { ...env, PATH: `${path}:${env.PATH}` }, root: `${root}${folder}` };
        await cases.keepAnswers(() => cases.expectStates(root, { f: state }, asked));
      }
    }
  });

  it("gives a program git's folder and environment", async () => {
    const config = { "filter.x.process": processOf("ok") };
    const { dir, root, linked, apart, tree } = cases.kept(() => {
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

      const apart = cases.repo({ "d/f": "ABC\n" });
      const tree = `${cases.dir}/apart-tree`;
      cases.puts(tree, { "d/f": "abd\n" });
      cases.puts(apart, { ".git/info/attributes": "* filter=x\n" });
      configure(apart, { ...config, "core.worktree": tree });
      return { dir: cases.dir, root, linked, apart, tree };
    });

    /** What each program was given, but for what a shell sets and what asks git itself to write no index. */
    const seen = (at: string) =>
      logged(at)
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
    const askedIn = [
      [root, {}],
      [`${root}/d`, { EXTRA: "a=b\nc" }],
      [linked, {}],
      [`${linked}/d`, {}],
      [`${root}/sub`, {}],
      [root, { GIT_DIR: ".git" }],
      [root, { GIT_DIR: `${root}/.git` }],
      [dir, { GIT_DIR: `${root}/.git`, GIT_WORK_TREE: root }],
      [apart, {}],
      [tree, { GIT_DIR: `${apart}/.git` }],
      [`${tree}/d`, { GIT_DIR: `${apart}/.git` }],
      [root, { GIT_WORK_TREE: "." }],
      [root, { GIT_WORK_TREE: root }],
      [root, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: root }],
      [root, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c", GIT_INDEX_FILE: ".git/index" }],
    ] as const;
    const rows = askedIn.map(([folder, more], i) => {
      const own = { ...logging, ...more, FILTER_LOG: `${log}-env-${i}` };
      writeFileSync(own.FILTER_LOG, "");
      const listed = cases.repository(folder, own).changesSync({ untracked: "no", renames: false });
      return { folder, more, own, listed, ours: seen(own.FILTER_LOG) };
    });
    const status = ["status", "--porcelain", "-z", "-uno", "--no-renames"];
    const said = await Promise.all(rows.map(({ folder, own }) => cases.ask(folder, status, own)));
    for (const [i, { folder, more, own, listed, ours }] of rows.entries()) {
      expect(listed?.toString(), folder).toEqual(said[i]?.toString());
      expect(ours, `${folder} ${JSON.stringify(more)}`).toEqual(seen(own.FILTER_LOG));
      // else the submodule's program too
      const alone = [linked, apart, tree].some((at) => folder.startsWith(at)) || folder.endsWith("/sub");
      expect(ours).toHaveLength(alone ? 1 : 2);
    }
  });

  it("starts none where the stat tells, and one process for a call's files", async () => {
    const rows = Array.from({ length: 12 }, (_, i): [string, string, string] => [`f${i}`, "ABC\n", "abc\n"]);
    const root = cases.copied(cases.kept(() => filtered({ "filter.x.process": processOf("ok") }, rows)));
    const paths = rows.map(([name]) => `${root}/${name}`);
    const repository = cases.repository(root, logging);
    const status = ["status", "--porcelain", "-z", "-uno"];
    const ask = async (question: () => unknown) => {
      logged();
      const answer = await question();
      const told = logged();
      return [String(answer), startsOf(told), told.filter((line) => line.name !== undefined).length];
    };
    const states = (changed: string) => paths.map((path) => (path.endsWith(changed) ? "modified" : "clean")).join();
    expect(await ask(() => repository.status(paths))).toEqual([states("none"), 1, 12]);
    const ids = paths.map(() => cases.blob(root, "ABC\n")).join();
    expect(await ask(() => repository.blobIds(paths))).toEqual([ids, 1, 12]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual(["", 1, 12]);
    expect(await ask(() => repository.diff({ format: "numstat" }))).toEqual(["", 1, 12]);
    const others = () => [
      repository.trackedSync(),
      repository.attributeSync(paths, "filter"),
      repository.untrackedSync(),
    ];
    expect(await ask(others)).toEqual([expect.any(String), 0, 0]);

    cases.puts(root, { f3: "abd\n" });
    expect(await ask(() => repository.diff({ format: "numstat" })), "asked once").toEqual(["1\t1\tf3\0", 1, 12]);

    cases.puts(root, { f3: "abc\n" });
    const past = new Date(1e12);
    paths.forEach((path) => utimesSync(path, past, past));
    await cases.ask(root, ["update-index", "--refresh"], logging);
    expect(await ask(() => cases.ask(root, status, logging)), "git, its index up to date").toEqual(["", 0, 0]);
    expect(await ask(() => repository.status(paths))).toEqual([states("none"), 0, 0]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual(["", 0, 0]);
    expect(await ask(() => repository.diff({ format: "numstat" }))).toEqual(["", 0, 0]);

    cases.puts(root, { f3: "abcd\n" });
    const says = await ask(() => cases.ask(root, status, logging));
    expect(says, "git, at another size").toEqual([" M f3\0", ...(gitIs(98) ? [1, 1] : [0, 0])]);
    expect(await ask(() => repository.changes({ untracked: "no" }))).toEqual([" M f3\0", 1, 1]);
    expect(await ask(() => repository.status(paths))).toEqual([states("f3"), 1, 1]);
  });

  it("starts one for a file of other nanoseconds under core.useNanosec alone", async () => {
    const status = ["status", "--porcelain", "-z", "-uno"];
    for (const nanosec of gitIs(98) ? ["false", "true"] : ["false"]) {
      const root = cases.kept(() => {
        const root = filtered({ "filter.x.process": processOf("ok") }, [["f", "ABC\n", "abc\n"]]);
        cases.git(root, "config", "core.trustCtime", "false");
        cases.git(root, "config", "core.useNanosec", nanosec);
        const seconds = 1e9;
        utimesSync(`${root}/f`, seconds, seconds);
        cases.askSync(root, ["update-index", "--refresh"], env);
        utimesSync(`${root}/f`, seconds, seconds + 0.25);
        return root;
      });
      const repository = cases.repository(root, logging);
      logged();
      expect(String(await repository.changes({ untracked: "no" }))).toBe("");
      expect(startsOf(logged()), nanosec).toBe(nanosec === "true" ? 1 : 0);
      expect(String(await cases.ask(root, ["--no-optional-locks", ...status], logging))).toBe("");
      expect(startsOf(logged()), `git, ${nanosec}`).toBe(nanosec === "true" ? 1 : 0);
    }
  });

  it("reads no file as new as the index in seconds, older in nanoseconds, under core.useNanosec", async () => {
    for (const nanosec of gitIs(98) ? ["false", "true"] : ["false"]) {
      const root = cases.keptRepo({ f: "a\r\n" }, (root) => {
        cases.git(root, "config", "core.useNanosec", nanosec);
        const seconds = 1e9;
        utimesSync(`${root}/f`, seconds, seconds + 0.25);
        cases.git(root, "update-index", "--refresh");
        utimesSync(`${root}/.git/index`, seconds, seconds + 0.5);
        cases.puts(root, { ".git/info/attributes": "f text\n" }); // git would convert it, were it to read it
      });
      const trusted = nanosec === "true";
      expect(await cases.expectChanges(root), nanosec).toEqual(trusted ? [] : [" M f"]);
      expect(await cases.expectDiff(root, { format: "name-status" }), nanosec).toBe(trusted ? "" : "M\0f\0");
      await cases.expectStates(root, { f: trusted ? "clean" : "modified" });
    }
  });

  it("gives a program no file descriptor but its own three, another program's pipes open too", async () => {
    const root = cases.copied(
      cases.kept(() => {
        const root = filtered({ "filter.x.process": processOf("ok"), "filter.y.clean": "cat; ls /dev/fd >.git/fds" }, [
          ["a", "ABC\n", "abc\n"],
          ["f", "ABC\n", "abc\n"],
        ]);
        cases.puts(root, { ".git/info/attributes": "a filter=x\nf filter=y\n" });
        return root;
      }),
    );
    expect(await cases.repository(root, logging).changes()).not.toBeNull();
    expect(startsOf(logged()), "the process beside it").toBe(1);
    const open = readFileSync(`${root}/.git/fds`, "utf8");
    spawnSync("/bin/sh", ["-c", "ls /dev/fd >.git/fds"], { cwd: root, stdio: "ignore" }); // those ls itself opens among them
    expect(open).toBe(readFileSync(`${root}/.git/fds`, "utf8"));
  });

  it("asks again for a file that changes while its program runs", async () => {
    const once = "tr a-z A-Z; [ -e .git/once ] || { : >.git/once; echo abc >f; }";
    const root = cases.copied(cases.kept(() => filtered({ "filter.x.clean": once }, [["f", "ABC\n", "xyz\n"]])));
    expect(await cases.repository(root, env).status([`${root}/f`])).toEqual(["clean"]);
    expect(await cases.states(root, ["f"], false, env)).toEqual(["clean"]);
  });

  it.each([
    ["clear()", (repository: GitRepository) => repository.clear()],
    ["clear() twice", (repository: GitRepository) => (repository.clear(), repository.clear())],
    ["dispose()", (repository: GitRepository) => repository.dispose()],
  ] as const)("gives a call under way across %s the filter's answer", async (_name, how) => {
    const root = cases.kept(() => filtered({ "filter.x.clean": "tr a-z A-Z" }, [["f", "ABC\n", "abc\n"]]));
    const repository = cases.repository(root, env);
    const pending = repository.status([`${root}/f`]);
    how(repository);
    expect(await pending).toEqual(["clean"]);
  });

  /** 200 files that take long to compare, and two under a filter: f by a clean, z by a process. */
  const slowToRead = () =>
    cases.shared("slow to read", () => {
      const big = "x".repeat(1 << 20);
      const root = filtered({ "filter.x.clean": "tr a-z A-Z", "filter.y.process": processOf("ok") }, [
        ["f", "ABC\n", "abc\n"],
        ...Array.from({ length: 200 }, (_, i): [string, string, string] => [`racy/${i}`, big, big]),
        ["z", "ABC\n", "abc\n"],
      ]);
      cases.puts(root, { ".git/info/attributes": "f filter=x\nz filter=y\n" });
      return root;
    });

  it("asks again for a call that met a filter with no environment, though another call gave it before it ended", async () => {
    const root = slowToRead();
    const repository = cases.repository(root, env);
    const slow = repository.status([`${root}/f`, ...Array.from({ length: 200 }, (_, i) => `${root}/racy/${i}`)]);
    // real wait: the call under way must meet f before the call between gives the environment; no state shows it
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(repository.statusSync([`${root}/f`]), "the call between").toEqual(["clean"]);
    expect((await slow)[0], "the call under way").toBe("clean");
  });

  it.each(["clear", "dispose"] as const)(
    "gives a sync call the filter's answer where reading the environment for its program calls %s()",
    (how) => {
      const root = cases.kept(() => filtered({ "filter.x.clean": "tr a-z A-Z" }, [["f", "ABC\n", "abc\n"]]));
      let armed = false;
      const variables: Record<string, string | undefined> = { ...env };
      Object.defineProperty(variables, "CLEARS", {
        enumerable: true,
        get: () => {
          if (armed) {
            armed = false;
            repository[how]();
          }
          return "1";
        },
      });
      const repository = new GitRepository({ root, env: variables, filters: true });
      armed = true;
      expect(repository.statusSync([`${root}/f`])).toEqual(["clean"]);
      expect(armed, "the environment was read").toBe(false);
    },
  );

  it("takes an empty file for an empty one, whatever its filter makes of it, where git diff does", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    const root = cases.kept(() =>
      filtered({ "filter.x.clean": 'cat; i=0; while [ $i -lt 20 ]; do echo "line $i"; i=$((i+1)); done' }, [
        ["empty", "", ""],
        ["full", text, ""],
        ["other", "a\n", ""],
      ]),
    );
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M empty", " M other"]);
    await cases.expectStates(root, { empty: "clean", full: "modified", other: "modified" }, { env });
    for (const format of ["raw", "numstat", "hunks"] as const) {
      expect(await cases.expectDiff(root, { format }, { env }), format).not.toContain("empty");
    }
  });

  it("takes an empty file the index recorded as empty, its blob not, as git diff does, which asks no filter of it; git status, which asks, fails", async () => {
    const emptied = (rows: Parameters<GitCases["stage"]>[1]) =>
      cases.kept(() => {
        const root = filtered({ "filter.x.clean": "exit 1", "filter.x.required": "true" }, [
          ["e", "x\n", "x\n"],
          ...rows,
        ]);
        const id = cases.git(root, "rev-parse", ":e").trim();
        cases.puts(root, { e: "" });
        cases.git(root, "update-index", "--cacheinfo", `100644,${id},e`); // no stat recorded: size 0
        rows.forEach(([name]) => utimesSync(`${root}/${name}`, 1e9, 1e9)); // touched, the same
        return root;
      });
    const alone = emptied([]);
    await cases.expectStates(alone, { e: "modified" }, { env });
    expect(await cases.ask(alone, ["status", "--porcelain", "-z", "--", "e"], env)).toBeNull();
    await cases.expectChanges(alone, undefined, { env });
    expect(cases.repository(alone, env).changesSync()).toBeNull();
    const root = emptied([["o", "o\n", "o\n"]]);
    // git diff asks the filter of o, touched, and fails on it alone
    expect(cases.repository(root, env).statusSync([`${root}/e`, `${root}/o`])).toEqual(["modified", "unknown"]);
    expect(await cases.ask(root, ["diff", "--name-status", "--", "e"], env)).toEqual(Buffer.from("M\te\n"));
    expect(await cases.ask(root, ["diff", "--name-status", "--", "o"], env)).toBeNull();
  });

  it("cleans a file asked from a folder below the top with that folder as GIT_PREFIX, where git diff and git status there do; an empty one git diff reads raw", async () => {
    const pathsIn = (root: string) => [`${root}/p`, `${root}/q`];
    const root = cases.copied(
      cases.kept(() => {
        const root = cases.repo({ ".gitattributes": "p filter=x\nq filter=x\n", "d/x": "1\n", p: "zz", q: "" });
        configure(root, { "filter.x.clean": 'printf %s "[$GIT_PREFIX]"; cat >/dev/null' });
        const stamp = (seconds: number) => pathsIn(root).forEach((path) => utimesSync(path, seconds, seconds));
        stamp(1e9); // older than the index: not racily clean
        cases.git(`${root}/d`, "add", "--", ...pathsIn(root)); // their blobs: "[d/]", cleaned with the prefix of d
        cases.git(root, "commit", "-q", "-m", "c");
        stamp(2e9); // git cleans them again, as started
        return root;
      }),
    ); // git diff writes to the index
    const below = `${root}/d`;
    const paths = pathsIn(root);
    const said = async (cwd: string, ...args: string[]) => String(await cases.ask(cwd, [...args, "--", ...paths], env));
    const changes = (cwd: string) =>
      String(cases.repository(cwd, env).changesSync({ untracked: "no", pathspecs: paths }));
    expect([await said(below, "diff", "--name-only", "-z"), await said(root, "diff", "--name-only", "-z")]).toEqual([
      "q\0",
      "p\0q\0",
    ]);
    expect([cases.repository(below, env).statusSync(paths), cases.repository(root, env).statusSync(paths)]).toEqual([
      ["clean", "modified"],
      ["modified", "modified"],
    ]);
    expect([await said(below, "status", "--porcelain", "-z"), await said(root, "status", "--porcelain", "-z")]).toEqual(
      ["", " M p\0 M q\0"],
    );
    expect([changes(below), changes(root)]).toEqual(["", " M p\0 M q\0"]);
  });

  it("names an empty file staged empty by its id where git diff HEAD does, its stat the same but for nanoseconds", async () => {
    const root = cases.kept(() => {
      const root = filtered({ "filter.x.clean": "exit 1" }, [["f", "A\n", "A\n"]]);
      utimesSync(`${root}/f`, 1e9, 1e9);
      cases.puts(root, { f: "" });
      cases.git(root, "-c", "filter.x.clean=", "-c", "core.trustctime=false", "add", "f");
      cases.git(root, "config", "core.checkStat", "minimal");
      const mtimeMs = statSync(`${root}/f`).mtimeMs;
      const second = Math.floor(mtimeMs / 1000);
      utimesSync(`${root}/f`, second, second + (mtimeMs / 1000 - second) / 2);
      return root;
    });
    const listed = await cases.expectDiff(root, { from: "HEAD" }, { env });
    expect(listed).toContain("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 M");
  });

  it("asks a program in git's order, which tells what it takes as it is once that gave up", async () => {
    const listed: (string | null)[] = [];
    for (const touched of ["a", "b", "c"]) {
      const upper = { "filter.x.clean": "tr a-z A-Z" };
      const root = cases.kept(() => {
        const root = cases.init();
        cases.puts(root, { ".git/info/attributes": "* filter=x\n", a: "abc\n", b: "abc\n", c: "abc\n" });
        configure(root, upper);
        cases.git(root, "add", "a", "b", "c");
        cases.git(root, "commit", "-q", "-m", "c");
        configure(root, { "filter.x.process": processOf("abort") });
        utimesSync(`${root}/${touched}`, 1e9, 1e9);
        // older than the files, whose stat then does not settle them
        utimesSync(`${root}/.git/index`, 11e8, 11e8);
        return root;
      });
      const changes = await cases.expectChanges(root, undefined, { env });
      expect(changes, "git status").toEqual([" M b", " M c"]);
      listed.push(await cases.expectDiff(root, { format: "name-only" }, { env }));
    }
    expect(listed).toEqual(["a\0b\0c\0", "b\0", "b\0c\0"]);

    // One it called changed is compared again: as it is, once the program gave up at a file of another size.
    const root = cases.keptRepo({ b: "abc\n", z: "abc\n" }, (root) => {
      cases.puts(root, { ".git/info/attributes": "* filter=x\n", b: "of another size\n" });
      configure(root, { "filter.x.process": processOf("abort") });
      utimesSync(`${root}/.git/index`, 11e8, 11e8);
    });
    expect(await cases.expectDiff(root, { format: "name-only" }, { env })).toBe("b\0");

    // git status compares again only those of the index's stat, as it refreshed that first.
    const twice = cases.keptRepo({ a: "abc\n", b: "abc\n", t: "abc\n" }, (twice) => {
      cases.puts(twice, { ".git/info/attributes": "* filter=x\n" });
      configure(twice, { "filter.x.process": processOf("abort") });
      utimesSync(`${twice}/.git/index`, 11e8, 11e8);
    });
    const reading = { env: { ...env, GIT_OPTIONAL_LOCKS: "0" } };
    expect(await cases.expectChanges(twice, undefined, reading)).toEqual([]);
  });

  /** A file's text in HEAD, in the index and on disk: null, none; `x:` before it, executable. On disk undefined: as
   *  the index has it and of its stat, else written anew. */
  type Sides = readonly [head: string | null, index: string | null, disk?: string | null];

  /** A repository of `files` in those states, none under a filter yet but all to be, its index newer than the disk's
   *  files or, `racy`, as new as those it settles. */
  const arranged = (files: Readonly<Record<string, Sides>>, racy = false) => {
    const root = cases.init();
    configure(root, { "core.trustctime": "false" });
    const put = (name: string, text: string | null, seconds: number) => {
      if (text === null) {
        rmSync(`${root}/${name}`, { force: true });
        return;
      }
      cases.puts(root, { [name]: text.replace(/^x:/, "") });
      chmodSync(`${root}/${name}`, text.startsWith("x:") ? 0o755 : 0o644);
      utimesSync(`${root}/${name}`, seconds, seconds);
    };
    const each = Object.entries(files);
    each.forEach(([name, [head]]) => put(name, head, 1e9 - 5));
    cases.git(root, "add", "-A");
    cases.git(root, "commit", "-q", "--allow-empty", "-m", "c");
    each.forEach(([name, [head, index]]) => head === index || put(name, index, 1e9));
    cases.git(root, "add", "-A");
    each.forEach(([name, [, , disk]]) => disk === undefined || put(name, disk, 11e8));
    cases.puts(root, { ".git/info/attributes": "* filter=x\n" });
    utimesSync(`${root}/.git/index`, racy ? 1e9 : 12e8, racy ? 1e9 : 12e8);
    return root;
  };

  const NAMED = `printf '{"start":true,"pid":0,"name":"%%s"}\\n' %f >>"$FILTER_LOG"`;
  const failing = { "filter.x.clean": `${NAMED}; exit 1`, "filter.x.required": "true" };
  const noCommand = { "filter.x.clean": "", "filter.x.required": "true" };
  const gives = { "filter.x.process": processOf("abort") }; // up at b, upper case before

  const FOUR = "ONE\nTWO\nTHREE\nFOUR\n";
  const TEN = Array.from({ length: 10 }, (_, i) => `LINE ${i}\n`).join("");
  const lower = TEN.toLowerCase();
  const longer = `${lower}more\n`; // renamed from it, once in upper case

  it.each<
    [
      name: string,
      files: Readonly<Record<string, Sides>>,
      config: Readonly<Record<string, string>>,
      answers: readonly [options: GitDiffOptions, listed: string | null, asked: string][],
      racy?: boolean,
    ]
  >([
    [
      "compares each file a stat does not settle once, in the order of the names",
      { a: ["abc\n", "abc\n", "abc\n"], b: ["abc\n", "abc\n", "abc\n"] },
      gives,
      [[{ format: "name-only" }, "a\0", "a b"]],
    ],
    [
      "compares with HEAD alone, whatever is staged",
      { a: ["ABC\nD\n", "ABC\nX\n", "abc\nd\n"], b: ["ABC\n", "ABC\n", "ABC\n"] },
      gives,
      [[{ format: "name-only" }, "", "a b"]],
    ],
    [
      "asks of a file HEAD has not at its count alone",
      { b: [null, "B\n", "b\n"], c: ["C\n", "C\n", "c\n"] },
      gives,
      [
        [{ format: "name-only" }, "b\0", "c"],
        [{ format: "numstat" }, "1\t0\tb\0", "c b"],
      ],
    ],
    [
      "asks nothing to list a file staged as new, or of another mode than HEAD's, its filter failing",
      { f: ["F\n", "x:F\n", "x:F\n"], n: [null, "N\n", "n\n"] },
      failing,
      [
        [{ format: "name-status" }, "M\0f\0A\0n\0", ""],
        [{ format: "numstat" }, null, "f"],
      ],
    ],
    [
      "lists them under a required filter with no command, and counts none",
      { f: ["F\n", "x:F\n", "x:F\n"], n: [null, "N\n", "n\n"] },
      noCommand,
      [
        [{ format: "name-only" }, "f\0n\0", ""],
        [{ format: "numstat" }, null, ""],
      ],
    ],
    [
      "asks nothing of what the filter option leaves out",
      { g: ["g\n", "g\n", null], m: ["M\n", "M\n", "x:M\n"], n: [null, "N\n", "n\n"] },
      failing,
      [
        [{ format: "numstat", filter: "D" }, "0\t1\tg\0", ""],
        [{ format: "numstat", filter: "T*" }, "", ""],
        [{ format: "numstat", filter: "D*" }, null, "m"],
      ],
    ],
    [
      "goes on past a file left out at which the program would give up",
      { b: [null, "B\n", "b\n"], c: ["C\n", "C\n", "x:c\nd\n"] },
      gives,
      [[{ format: "numstat", filter: "M" }, "1\t0\tc\0", "c"]],
    ],
    [
      "counts in the order of diff.orderFile",
      {
        a: ["X\n", "X\n", "x:x\nx\n"],
        b: ["X\n", "X\n", "x:x\nx\n"],
        c: ["X\n", "X\n", "x:x\nx\n"],
      },
      { ...gives, "diff.orderFile": ".git/order" },
      [[{ format: "numstat" }, "1\t0\tc\x002\t1\tb\x002\t1\ta\0", "c b"]],
    ],
    [
      "compares an emptied file with no program, which its count asks",
      { b: ["ABC\n", "ABC\n", ""], c: ["ABC\n", "ABCD\n", "abc\n"] },
      gives,
      [
        [{ format: "name-only" }, "b\0", "c"],
        [{ format: "numstat" }, "0\t1\tb\0", "c b"],
      ],
    ],
    [
      "asks of the files as new as the index first, of those HEAD has not last",
      { a: [null, "A\n"], c: ["B\n", "C\n"], d: ["D\n", "D\n", "d\n"] },
      { "filter.x.process": processOf("ok") },
      [[{ format: "name-only" }, "a\0c\0", "c a d"]],
      true,
    ],
    [
      "asks of the added files to find renames, of an empty one at its count",
      { b: [null, "", ""], n: [null, "N\n", "n\n"], o: ["N\n", "N\n", null] },
      { "filter.x.process": processOf("ok") },
      [
        [{ format: "name-status" }, "A\0b\0A\0n\0D\0o\0", ""],
        [{ format: "name-status", renames: true }, "A\0b\0R100\0o\0n\0", "n"],
        [{ format: "numstat", renames: true }, "0\t0\tb\x000\t0\t\0o\0n\0", "n b"],
      ],
    ],
    [
      "counts a file it compared before the program gave up by the text it read then",
      { a: ["X\n", "X\n", "x\nx\n"], b: ["B\n", "B\n", "b\nb\n"] },
      { ...gives, "diff.orderFile": ".git/order" },
      [[{ format: "numstat" }, "2\t1\tb\x001\t0\ta\0", "a b"]],
    ],
    [
      "reads no file only its stat changed without the refresh, renamed before the program gives up, counted after",
      { p: [FOUR, null], a: [null, FOUR, `${FOUR.toLowerCase()}five\n`], b: ["BEE\n", "BEE\n", "bee\nbee bee\n"] },
      { ...gives, "diff.autoRefreshIndex": "false" },
      [[{ format: "numstat", renames: true }, "1\t0\t\0p\0a\x002\t1\tb\0", "a b"]],
    ],
    [
      "reads no file only its stat changed without the refresh, renamed and counted after the program gave up",
      { p: [FOUR, null], c: [null, FOUR, `${FOUR.toLowerCase()}five\n`], b: ["BEE\n", "BEE\n", "bee\nbee bee\n"] },
      { ...gives, "diff.autoRefreshIndex": "false" },
      [[{ format: "numstat", renames: true }, "2\t1\tb\x005\t4\t\0p\0c\0", "c b"]],
    ],
    [
      "keeps the exact renames of a program that then gives up",
      { a: [null, "N\n", `${TEN.toLowerCase()}`], b: [null, "B\n", "b\n"], d: [TEN, TEN, null] },
      gives,
      [[{ format: "numstat", renames: true }, "0\t0\t\0d\0a\x001\t0\tb\0", "a b"]],
    ],
  ])("git diff %s", async (_name, files, config, answers, racy) => {
    const root = cases.kept(() => {
      const root = arranged(files, racy);
      cases.puts(root, { ".git/order": "c\nb\na\n" });
      configure(root, config);
      return root;
    });
    const repository = cases.repository(root, logging);
    /** Each file asked of, once: git asks several times of one. */
    const asked = () => Array.from(new Set(logged().flatMap((line) => line.name ?? []))).join(" ");
    for (const [options, listed, names] of answers) {
      logged();
      const ours = repository.diffSync(options)?.toString() ?? null;
      expect([ours, asked()], JSON.stringify(options)).toEqual([listed, names]);
      expect([await cases.diff(root, options, { env: logging }), asked()], "git's").toEqual([listed, names]);
    }
  });

  it.each<[name: string, files: Readonly<Record<string, Sides>>, GitDiffOptions, gits: string | null]>([
    ["counts", { a: [null, "N\n", longer], d: [TEN, TEN, null] }, { format: "numstat" }, "11\t10\t\0d\0a\x001\t0\tb\0"],
    [
      "counts one renamed for its base name",
      { "a/f": [null, "N\n", longer], "d/f": [TEN, TEN, null] },
      { format: "numstat" },
      "11\t10\t\0d/f\0a/f\x001\t0\tb\0",
    ],
    [
      "finds no rename, between two sources",
      { a: [null, "N\n", longer], c: ["X\n", "X\n", null], d: [TEN, TEN, null] },
      { format: "name-status" },
      "A\0a\0A\0b\0D\0c\0D\0d\0",
    ],
    [
      "scores a rename by the size its text had filtered",
      { a: [null, "N\n", `${lower}${"ߐ".repeat(20)}\n`], c: ["X\n", "X\n", null], d: [lower, lower, null] },
      { format: "name-status" },
      "R053\0d\0a\0A\0b\0D\0c\0",
    ],
    [
      "gives up as it counts",
      { b: [null, "B\n", ""], n: [null, "N\n", longer], d: [TEN, TEN, null] },
      { format: "numstat" },
      "0\t0\tb\x0011\t10\t\0d\0n\0",
    ],
    ["fails", { a: [null, "N\n", longer], d: [TEN, TEN, null] }, { format: "numstat" }, null],
  ])(
    "answers as git, which reads a file it compared for a rename anew, as it is once its program gave up: it %s",
    async (name, files, options, gits) => {
      const root = cases.kept(() => {
        const root = arranged({ b: [null, "B\n", "b\n"], ...files });
        configure(root, gives);
        if (name === "fails") {
          configure(root, { "filter.x.required": "true", "filter.y.process": gives["filter.x.process"] });
          cases.puts(root, { ".git/info/attributes": "* filter=x\nb filter=y\n" });
        }
        return root;
      });
      expect(await cases.expectDiff(root, { ...options, renames: true }, { env })).toBe(gits);
      if (options.format === "numstat") {
        // git shows the id of the file as it is, at times beside the text the program had made
        expect(cases.repository(root, env).diffSync({ format: "patch", renames: true })).toBeNull();
      }
    },
  );

  it("has git status's changes there too, which finds no rename", async () => {
    const root = cases.kept(() => {
      const root = arranged({ c: ["X\n", "X\n"], d: [TEN, TEN] });
      rmSync(`${root}/c`);
      rmSync(`${root}/d`);
      cases.puts(root, { a: longer, b: "b\n" });
      cases.git(root, "add", "-N", "a", "b");
      configure(root, gives);
      return root;
    });
    const listed = [" A a", " A b", " D c", " D d"];
    expect(await cases.expectChanges(root, undefined, { env, renames: true })).toEqual(listed);
    expect(await cases.expectChanges(root, undefined, { env })).toEqual(listed);
  });

  it("calls a conflict unmerged where its required filter fails, as git status, which asks of none", async () => {
    const root = cases.kept(() => {
      const root = arranged({ f: ["F\n", "F\n", "<<<\n"] });
      const id = cases.git(root, "rev-parse", "HEAD:f").trim();
      const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tf\n`).join("");
      cases.gitIn(root, `0 ${"0".repeat(id.length)}\tf\n${stages}`, "update-index", "--index-info");
      configure(root, failing);
      return root;
    });
    expect(cases.repository(root, env).statusSync([`${root}/f`])).toEqual(["unmerged"]);
    expect(await cases.expectChanges(root, undefined, { env })).toEqual(["UU f"]);
    expect(await cases.states(root, ["f"], false, env), "git diff").toBeNull();
  });

  it("answers where git fails only as it refreshes its index, its answer given", async () => {
    const root = cases.copied(
      cases.kept(() => {
        const root = arranged({ a: ["A\n", "A\n", "a\n"], b: ["B\n", "B\n", "b\n"] });
        const fails = `[ %f = a ] && tr a-z A-Z`;
        configure(root, { "filter.x.clean": fails, "filter.x.required": "true" });
        return root;
      }),
    ); // git diff locks the index
    expect(
      cases
        .repository(root, env)
        .diffSync({ pathspecs: ["a"] })
        ?.toString(),
    ).toBe("");
    cases.failure = "";
    expect(await cases.ask(root, ["diff", "--raw", "HEAD", "--", "a"], env)).toBeNull();
    expect(cases.failure).toContain("b: clean filter 'x' failed");
  });

  describe("in repositories of one content", () => {
    const refusing = (files: Readonly<Record<string, Sides>>) => {
      const root = arranged(files);
      cases.puts(root, { ".git/info/attributes": "f filter=x\n" });
      configure(root, { "filter.x.clean": COUNTED });
      return root;
    };
    /** The repositories, each row writing the config of all. */
    const made = () => {
      const text = "1\n2\n3\n4\n5\n";
      const inner = cases.repo({ g: "a\n" });
      const outer = refusing({});
      const commit = cases.git(inner, "rev-parse", "HEAD").trim();
      cases.git(outer, "update-index", "--add", "--cacheinfo", `160000,${commit},sub`);
      return {
        root: refusing({ f: ["F\n", "F\n", "f\n"], plain: ["P\n", "P\n"] }),
        f: refusing({ f: ["P\n", "P\n", "P\n"], plain: ["P\n", "P\n"] }),
        plain: refusing({ f: ["F\n", "F\n"], plain: ["P\n", "P\n", "P\n"] }),
        emptied: refusing({ plain: ["P\n", "P\n", ""] }),
        staged: refusing({ old: [`${text}6\n`, null], new: [null, `${text}7\n`] }),
        outer,
      };
    };
    let repositories: ReturnType<typeof made>;
    const configs = new Map<string, string>();

    beforeAll(() => {
      repositories = cases.copied(cases.shared("refusing", made));
      for (const dir of Object.values(repositories)) {
        configs.set(dir, readFileSync(`${dir}/.git/config`, "utf8"));
      }
    });

    it.each(["clean", "smudge", "process", "required = maybe"])(
      "fails where git reads a filter it refuses, another's than the file's or not: %s",
      async (line) => {
        const { root, f, plain, emptied, staged, outer } = repositories;
        for (const [dir, config] of configs) {
          writeFileSync(`${dir}/.git/config`, `${config}[filter "y"]\n\t${line}\n`);
        }
        expect(cases.repository(root, logging).statusSync([`${root}/f`, `${root}/plain`])).toEqual([
          "unknown",
          "clean",
        ]);
        for (const [name, dir] of Object.entries({ f, plain })) {
          expect(await cases.expectDiff(dir, { format: "raw" }, { env: logging }), name).toBeNull();
          await cases.expectChanges(dir, undefined, { env: logging });
          expect(cases.repository(dir, logging).changesSync(), name).toBeNull();
        }
        // a file emptied, and what is staged: git looks at how each is converted as it compares, counts or pairs it
        expect(await cases.expectDiff(emptied, { format: "raw" }, { env: logging })).toBeNull();
        const to = { index: true } as const;
        expect(await cases.expectDiff(staged, { to, format: "raw" }, { env: logging })).toContain("A\0new");
        expect(await cases.expectDiff(staged, { to, format: "raw", renames: true }, { env: logging })).toBeNull();
        expect(await cases.expectDiff(staged, { to, format: "numstat" }, { env: logging })).toBeNull();
        expect(await cases.expectChanges(staged, undefined, { env: logging })).toEqual(["A  new", "D  old"]);
        await cases.expectChanges(staged, undefined, { env, renames: true });
        expect(cases.repository(staged, logging).changesSync({ renames: true })).toBeNull();
        // a submodule's commit is no content
        expect(await cases.expectDiff(outer, { to, format: "numstat" }, { env: logging })).toBe("1\t0\tsub\0");
        expect(startsOf(logged())).toBe(0);
      },
    );
  });

  it.each([
    ["only a smudge", { "filter.x.smudge": "cat" }],
    ["an empty clean", { "filter.x.clean": "" }],
  ])("reads a replaced blob, not the file it is of, for a filter of %s", async (_name, config) => {
    const root = cases.kept(() => {
      const root = arranged({ f: ["A\n", "B\n"] });
      cases.puts(root, { other: "1\n2\n3\n4\n" });
      const other = cases.git(root, "hash-object", "-w", "--no-filters", "other").trim();
      cases.git(root, "replace", cases.git(root, "rev-parse", ":f").trim(), other);
      configure(root, config);
      return root;
    });
    expect(await cases.expectDiff(root, { to: { index: true }, format: "numstat" }, { env })).toBe("4\t1\tf\0");
    expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBe("4\t1\tf\0");
  });

  it("asks git diff's counts last, for a file whose mode changed too, after every comparison", async () => {
    for (const touched of ["a", "b", "c"]) {
      const root = cases.keptRepo({ a: "A\nB\n", b: "A\nB\n", c: "A\nB\n" }, (root) => {
        cases.puts(root, { ".git/info/attributes": "* filter=x\n", a: "a\nb\nc\n", b: "a\nb\nc\n", c: "a\nb\nc\n" });
        chmodSync(`${root}/${touched}`, 0o755);
        configure(root, { "filter.x.process": processOf("abort") });
      });
      expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toContain("\tb\0");
    }
  });

  it("starts none for a file rewritten in the second the index recorded, as git, which compares whole seconds", async () => {
    const root = cases.keptRepo({ f: "abc\n" }, (root) => {
      const mtimeMs = statSync(`${root}/f`).mtimeMs;
      const second = Math.floor(mtimeMs / 1000);
      cases.puts(root, { ".git/info/attributes": "* filter=x\n", f: "xyz\n" });
      configure(root, { "filter.x.clean": COUNTED, "core.checkStat": "minimal", "core.trustctime": "false" });
      utimesSync(`${root}/f`, second, second + (mtimeMs / 1000 - second) / 2);
      utimesSync(`${root}/.git/index`, second + 5, second + 5);
    });
    logged();
    expect(cases.repository(root, logging).statusSync([`${root}/f`])).toEqual(["clean"]);
    expect(cases.repository(root, logging).changesSync()?.toString()).toBe("");
    expect(startsOf(logged()), "ours").toBe(0);
    expect(await cases.states(root, ["f"], false, logging)).toEqual(["clean"]);
    expect(startsOf(logged()), "git's").toBe(0);
  });

  it.each([
    ["clean", { "filter.x.clean": "exit 1", "filter.x.required": "true" }, { "filter.x.required": "true" }],
    ["process", { "filter.x.process": processOf("badlen") }, {}],
  ])(
    "has no counts of an empty file its %s fails at, which git asks for its id alone",
    async (_name, config, others) => {
      const { root, works, empty } = cases.kept(() => {
        const emptied = (config: Readonly<Record<string, string>>) => {
          const root = cases.repo({ b: "ABC\n" });
          cases.puts(root, { ".git/info/attributes": "* filter=x\n", b: "" });
          configure(root, config);
          return root;
        };
        const empty = cases.repo({ b: "" });
        cases.puts(empty, { ".git/info/attributes": "* filter=x\n" });
        configure(empty, config);
        utimesSync(`${empty}/b`, 1e9, 1e9);
        return { root: emptied(config), works: emptied({ ...others, "filter.x.clean": "cat" }), empty };
      });
      expect(await cases.expectDiff(root, { format: "raw" }, { env })).toContain("M\0b");
      expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBeNull();
      expect(await cases.expectDiff(works, { format: "numstat" }, { env })).toBe("0\t1\tb\0");
      // of an entry as empty git asks as it refreshes its index, after its answer
      expect(await cases.expectDiff(empty, { format: "raw" }, { env })).toBe("");
      expect(cases.repository(empty, env).statusSync([`${empty}/b`])).toEqual(["clean"]);
    },
  );

  it("compares what a filter makes of a file with the blob another replaces, and starts none for what is staged", async () => {
    const replaced = (text: string, command: string) => {
      const root = cases.repo({ f: "ABC\n" });
      const id = cases.git(root, "rev-parse", "HEAD:f").trim();
      cases.puts(root, { ".git/info/attributes": "* filter=x\n", other: "xyz\n", f: text });
      cases.git(root, "replace", id, cases.git(root, "hash-object", "-w", "--no-filters", "other").trim());
      configure(root, { "filter.x.clean": command });
      utimesSync(`${root}/f`, 1e9, 1e9);
      return root;
    };
    const upper = `${COUNTED}; tr a-z A-Z`;
    const { changed, same } = cases.kept(() => ({
      changed: [replaced("abc\n", upper), replaced("xyz\n", upper)],
      same: replaced("xyz\n", "echo xyz"),
    }));
    for (const root of changed) {
      await cases.expectStates(root, { f: "modified" }, { env: logging });
      expect(await cases.expectDiff(root, { format: "raw" }, { env: logging })).toContain("M\0f");
      logged();
      await cases.expectDiff(root, { to: { index: true }, format: "numstat" }, { env: logging });
      expect(startsOf(logged()), "what is staged").toBe(0);
    }
    await cases.expectStates(same, { f: "clean" }, { env });
    expect(await cases.expectDiff(same, { format: "raw" }, { env })).toBe("");
  });

  it("asks a program of a file of another size where git diff compares it, and not where it was staged as new", async () => {
    const root = cases.kept(() => {
      const root = filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]);
      const past = new Date(1e12);
      cases.puts(root, { new: "N\n" });
      cases.git(root, "-c", "filter.x.clean=", "add", "new");
      utimesSync(`${root}/f`, past, past);
      cases.git(root, "update-index", "--refresh", "f");
      cases.puts(root, { new: "longer\n", f: "abcabc\n" });
      return root;
    });
    const repository = cases.repository(root, logging);
    for (const [format, starts] of [
      ["name-status", 1],
      ["numstat", 2],
    ] as const) {
      logged();
      const listed = repository.diffSync({ format })?.toString();
      expect(startsOf(logged()), format).toBe(starts);
      expect(listed).toBe(await cases.diff(root, { format }, { env: logging }));
      expect(startsOf(logged()), `git's, ${format}`).toBeGreaterThanOrEqual(starts);
    }
  });

  it("starts none that a repository's own config names unless `filters` is true", async () => {
    const root = cases.copied(
      cases.kept(() =>
        filtered({ "filter.x.clean": ": >.git/cleaned; cat", "filter.y.process": ": >.git/processed; exit 1" }, [
          ["c", "ABC\n", "abc\n"],
          ["p", "ABC\n", "abc\n"],
        ]),
      ),
    );
    cases.puts(root, { ".git/info/attributes": "c filter=x\np filter=y\n" });
    const paths = [`${root}/c`, `${root}/p`];
    const started = () => ["cleaned", "processed"].filter((name) => existsSync(`${root}/.git/${name}`));
    for (const said of ["{}", '{"filters":null}', '{"filters":1}', '{"filters":"true"}']) {
      const repository = new GitRepository({ root, env, ...JSON.parse(said) });
      const answers = [
        await repository.status(paths),
        await repository.changes(),
        await repository.diff(),
        await repository.blobIds(paths),
      ];
      expect(started(), said).toEqual([]);
      expect(answers, said).toEqual([["unknown", "unknown"], null, null, [null, null]]);
    }
    await new GitRepository({ root, env, filters: true }).status(paths);
    expect(started(), "asked for").toEqual(["cleaned", "processed"]);
  });

  it("starts none for another user's repository, nor with `filters` false", async () => {
    const root = cases.kept(() => filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]));
    const asked = async (repository: GitRepository) => [
      await repository.status([`${root}/f`]),
      (await repository.changes({ untracked: "no" }))?.toString(),
      repository.diffSync()?.toString(),
      startsOf(logged()),
    ];
    const none = [["unknown"], undefined, undefined, 0];
    const other = { ...logging, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
    expect(await asked(cases.repository(root, other)), "another user's").toEqual(none);
    expect(await cases.ask(root, ["status"], other)).toBeNull();
    const off = new GitRepository({ root, env: logging, filters: false });
    expect(await asked(off), "off").toEqual(none);
    off.clear();
    expect(await asked(off), "off, cleared").toEqual(none);
    const on = new GitRepository({ root, env: logging, filters: true });
    expect(await asked(on), "on").toEqual([["clean"], "", "", 3]);
    expect(await asked(off), "off, beside one that started them").toEqual(none);
  });

  it("answers null in changes() with `filters` false for a filtered file of another size, in a submodule too", async () => {
    const { root, above } = cases.copied(
      cases.kept(() => {
        const root = filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]);
        const above = cases.repo({ top: "1\n" });
        cases.git(above, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", root, "sub");
        // Not by its path, which a copy has another of
        cases.git(above, "config", "-f", ".gitmodules", "submodule.sub.url", "./r");
        cases.commit(above);
        cases.git(`${above}/sub`, "config", "filter.x.clean", COUNTED);
        cases.git(`${above}/sub`, "config", "core.attributesFile", `${root}/.git/info/attributes`);
        return { root, above };
      }),
    );
    const past = new Date(1e12);
    for (const [asked, at] of [
      [root, root],
      [above, `${above}/sub`],
    ] as const) {
      utimesSync(`${at}/f`, past, past);
      cases.git(at, "update-index", "--refresh", "f");
      const off = new GitRepository({ root: asked, env, filters: false });
      const changes = () => off.changesSync({ untracked: "no" })?.toString();
      logged();
      expect(changes(), "its stat tells").toBe("");
      cases.puts(at, { f: "longer\n" });
      expect(changes(), asked).toBeUndefined();
      expect(startsOf(logged())).toBe(0);
    }
  });

  it("finds the filter in every home of git's config, and sees it change on a kept object", async () => {
    const text = `[filter "x"]\n\tclean = tr a-z A-Z\n`;
    const { root, other } = cases.copied(
      cases.kept(() => {
        cases.puts(cases.dir, { "a-config": text });
        return { root: filtered({}, [["f", "ABC\n", "abc\n"]]), other: `${cases.dir}/a-config` };
      }),
    );
    for (const more of [
      { GIT_CONFIG_GLOBAL: other },
      { GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_SYSTEM: other },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "filter.x.clean", GIT_CONFIG_VALUE_0: "tr a-z A-Z" },
      { GIT_CONFIG_PARAMETERS: "'filter.x.clean'='tr a-z A-Z'" },
    ]) {
      await cases.keepAnswers(() => cases.expectStates(root, { f: "clean" }, { env: { ...env, ...more } }));
    }
    const repository = cases.repository(root, env);
    const config = readFileSync(`${root}/.git/config`, "utf8");
    const configured = (more: string) => writeFileSync(`${root}/.git/config`, config + more);
    const worktrees = "[extensions]\n\tworktreeConfig = true\n";
    const steps: [change: () => void, state: string][] = [
      [() => {}, "modified"],
      [() => configured(`[include]\n\tpath = ${other}\n`), "clean"],
      [() => configured(""), "modified"],
      [() => configured(worktrees), "modified"],
      [() => appendFileSync(`${root}/.git/config.worktree`, text), "clean"],
      [() => configured(`${worktrees}[filter "x"]\n\tprocess =\n`), "modified"],
      [() => configured(worktrees), "clean"],
      [() => cases.puts(root, { ".gitattributes": "f filter=y\n", ".git/info/attributes": "" }), "modified"],
      [() => cases.puts(root, { ".gitattributes": "f filter=x\n" }), "clean"],
      [() => cases.puts(root, { f: "abd\n" }), "modified"],
    ];
    for (const [i, [change, state]] of steps.entries()) {
      change();
      unsettle(root, 1e9 + i);
      expect(repository.statusSync([`${root}/f`]), String(change)).toEqual([state]);
      const listed = await cases.keepAnswers(() => cases.diff(root, { format: "name-only" }, { env }));
      expect(listed, String(change)).toBe(state === "clean" ? "" : "f\0");
    }
  });

  it("starts a call's program once, though another call met the filter with no environment while it ran", async () => {
    const root = slowToRead();
    const repository = cases.repository(root, logging);
    // z, last, is met long after the call between asked for the environment: given it, its own call never lacked it
    const slow = repository.status([...Array.from({ length: 200 }, (_, i) => `${root}/racy/${i}`), `${root}/z`]);
    expect(repository.statusSync([`${root}/z`]), "the call between").toEqual(["clean"]);
    expect((await slow).at(-1), "the call under way").toBe("clean");
    expect(startsOf(logged())).toBe(2);
  });

  it("answers calls at once, each with its own program, which ends with it", async () => {
    const rows = ["abc\n", "abd\n"].flatMap((text, i) =>
      ["a", "b", "c"].map((name): [string, string, string] => [`${name}${i}`, "ABC\n", text]),
    );
    const root = cases.kept(() => filtered({ "filter.x.process": processOf("ok") }, rows));
    const repository = cases.repository(root, logging);
    const run = async () => {
      const beside = cases.ask(root, ["version"], logging); // a child of Node's
      const listed = (await repository.changes({ untracked: "no" }))?.toString();
      expect(await beside).not.toBeNull();
      return listed;
    };
    const answers = await Promise.all(Array.from({ length: 8 }, run));
    expect(answers).toEqual(Array.from({ length: 8 }, () => " M a1\0 M b1\0 M c1\0"));
    const told = logged();
    const pids = told.flatMap((line) => (line.start ? line.pid : []));
    expect(pids).toHaveLength(8);
    const ended = told.flatMap((line) => (line.end ? line.pid : []));
    const byNumber = (a: number, b: number) => a - b;
    expect(ended.sort(byNumber)).toEqual(pids.sort(byNumber));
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
    const root = cases.kept(() =>
      filtered({ "filter.x.clean": "echo said >&2; exec <&-; echo A" }, [
        ["f", "A\n", "0123456789abcde\n".repeat(70_000)],
      ]),
    );
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const args = JSON.stringify({ mode: "git-filter-pipe", dir: root, name: "f" });
    const child = spawnSync(process.execPath, [helper, args], { encoding: "utf8", env, timeout: 20_000 });
    expect([child.signal, child.stdout, child.stderr]).toEqual([null, '[["clean"],["clean"]]\n', "said\nsaid\n"]);
  });

  it("gives a program a stderr it can write to where this process closed its own, as git", () => {
    // A shell's echo that cannot write keeps its text, and prints it with the next one
    const root = cases.copied(
      cases.kept(() => filtered({ "filter.x.clean": "echo said >&2; cat >/dev/null; echo A" }, [["f", "A\n", "x\n"]])),
    );
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const args = JSON.stringify({ mode: "git-filter-pipe", dir: root, name: "f", closeStderr: true });
    const child = spawnSync(process.execPath, [helper, args], { encoding: "utf8", env, timeout: 20_000 });
    const git = spawnSync("sh", ["-c", "git status --porcelain 2>&-"], { cwd: root, encoding: "utf8", env });
    expect([child.signal, child.stdout, git.stdout]).toEqual([null, '[["clean"],["clean"]]\n', ""]);
  });

  it("reads a program's environment as the first is needed, and again after clear()", async () => {
    const root = cases.kept(() =>
      filtered({ "filter.x.clean": '[ "$CASE" = upper ] && tr a-z A-Z || cat' }, [["f", "ABC\n", "abc\n"]]),
    );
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

    const inheriting: typeof env = Object.create({ ...env, CASE: "upper" });
    const inherited = cases.repository(root, inheriting);
    expect(inherited.statusSync(file), "inherited variables").toEqual(["clean"]);
    let throws = true;
    const faulty = Object.defineProperty({ ...env, CASE: "upper" }, "LATE", {
      enumerable: true,
      get() {
        if (throws) {
          throw new Error("no such variable");
        }
        return "";
      },
    });
    const kept = cases.repository(root, faulty);
    expect(() => kept.statusSync(file)).toThrow("no such variable");
    throws = false;
    expect(kept.statusSync(file), "read again").toEqual(["clean"]);
  });

  it("asks of the names it was given, whatever the caller makes of its array after", async () => {
    const rows = ["a/f", "b/f"].map((name): [string, string, string] => [name, "ABC\n", "abd\n"]);
    const root = cases.kept(() => filtered({ "filter.x.clean": "tr a-z A-Z" }, rows));
    for (const key of ["folders", "pathspecs"] as const) {
      const names = ["a"];
      const options = { [key]: names, untracked: "no" } as const;
      // each the first to need a program, so that it asks twice
      const changes = cases.repository(root, env).changes(options);
      const diff = cases.repository(root, env).diff({ [key]: names, format: "name-only" });
      names[0] = "b";
      expect([(await changes)?.toString(), (await diff)?.toString()], key).toEqual([" M a/f\0", "a/f\0"]);
    }
  });

  it.each([
    ["reads on", ""],
    ["has closed its input and output", "exec <&- >&-; "],
  ])("ends a program that %s with the worker that asks of it", async (_name, first) => {
    const told = '{"start":true,"pid":%d}\\n';
    const rows = ["a", "b"].map((name): [string, string, string] => [name, "ABC\n", "abc\n"]);
    const command = `printf '${told.replace("%d", "%%d")}' $$ >>"$FILTER_LOG"; ${first}exec sleep 20`;
    const root = cases.kept(() => filtered({ "filter.x.clean": command }, rows));
    const code = `
      import(${JSON.stringify(import.meta.resolve("fast-fs-hash"))}).then(({ GitRepository }) => {
        void new GitRepository({ root: ${JSON.stringify(root)}, filters: true }).changes();
      });
    `;
    const worker = new Worker(code, { eval: true, env: logging });
    await expect.poll(() => readFileSync(log, "utf8"), { timeout: 10_000 }).toContain("pid");
    const begun = performance.now();
    await worker.terminate();
    expect(performance.now() - begun, "ms").toBeLessThan(10_000);
    const pids = logged().map((line) => line.pid);
    expect(pids).toHaveLength(1);
    expect(() => process.kill(pids[0]!, 0)).toThrow("ESRCH");
  });

  it("gives a program a worker's own environment", async () => {
    const root = cases.kept(() =>
      filtered({ "filter.x.clean": 'cat >/dev/null; printf "$FROM_WORKER"' }, [["f", "its own", "x\n"]]),
    );
    const code = `
      process.env.FROM_WORKER = "its own";
      import(${JSON.stringify(import.meta.resolve("fast-fs-hash"))}).then(({ GitRepository }) => {
        const repository = new GitRepository({ root: ${JSON.stringify(root)}, filters: true });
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
    const root = cases.kept(() => {
      const inner = cases.repo({ g: "a\n" });
      const root = cases.repo({ f: "a\n" });
      cases.git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
      cases.git(root, "commit", "-q", "-m", "sub");
      cases.puts(`${root}/.git/modules/sub`, { "info/attributes": "* filter=x\n" });
      cases.puts(root, { "sub/g": "b\n", f: "b\n" });
      configure(`${root}/sub`, { "filter.x.clean": "tr a-z A-Z", "filter.x.required": "true" });
      return root;
    });
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M f", " M sub"]);
    const fails = cases.next(root, (now) => configure(`${now}/sub`, { "filter.x.clean": "exit 1" }));
    cases.failure = "";
    await cases.expectChanges(fails, undefined, { env });
    expect(cases.failure).toContain("clean filter 'x' failed");
    const states = cases.repository(fails, env).statusSync([`${fails}/sub`, `${fails}/f`]);
    expect(states).toEqual(["unknown", "modified"]);
  });
});

it.runIf(isWindows)("starts no filter's program on Windows", () => {
  const root = cases.repo({ f: "ABC\n" });
  cases.git(root, "config", "filter.x.clean", "tr a-z A-Z");
  cases.puts(root, { ".gitattributes": "f filter=x\n", f: "abc\n" });
  expect(cases.repository(root).statusSync([`${root}/f`])).toEqual(["unknown"]);
});
