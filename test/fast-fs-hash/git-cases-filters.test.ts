import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const isWindows = process.platform === "win32";

const cases = new GitCases("git-cases-filters");

afterAll(() => cases.clean());

describe.skipIf(isWindows)("GitRepository and the programs a filter names", () => {
  const env: GitCases["env"] = { ...cases.env, LC_ALL: "C" }; // as git is asked: a program that sorts tells
  const log = `${cases.dir}/log`;
  /** For the rows that tell which programs are started: its name, of this run alone, has git asked at each. */
  const logging: GitCases["env"] = { ...env, FILTER_LOG: log };
  const logged = () => readFileSync(log, "utf8");

  beforeEach(() => writeFileSync(log, ""));

  const configure = (root: string, config: Readonly<Record<string, string>>) => {
    for (const [key, value] of Object.entries(config)) {
      cases.git(root, "config", key, value);
    }
  };

  /** A repository whose files are all under the filter x of that config. */
  const filtered = (config: Readonly<Record<string, string>>, rows: Parameters<GitCases["stage"]>[1]) => {
    const root = cases.init();
    cases.puts(root, { ".git/info/attributes": "* filter=x\n" });
    cases.stage(root, rows);
    configure(root, config);
    return root;
  };

  const UPPER = "tr a-z A-Z";
  /** A clean filter that upper-cases and writes its start to the log. */
  const COUNTED = `echo start >>"$FILTER_LOG"; ${UPPER}`;

  /** Texts in git's packets, null the packet that ends some. */
  const packets = (...lines: (string | null)[]) =>
    lines.map((line) => (line === null ? "0000" : (line.length + 4).toString(16).padStart(4, "0") + line)).join("");
  const HELLO = packets("git-filter-server\n", "version=2\n", null, "capability=clean\n", null);
  const ABC = packets("status=success\n", null, "ABC\n", null, null);
  /** A process that says what is in that file of .git, whatever it is asked, and logs what it is. */
  const saying = (file: string) => {
    const to = '>>"$' + '{FILTER_LOG:-/dev/null}"';
    return `echo "start $$" ${to}; cat .git/${file}; cat ${to}; echo "end $$" ${to}`;
  };

  it("starts none that a repository's own config names unless `filters` is true", async () => {
    const root = cases.copied(
      cases.kept(() => {
        const config = { "filter.x.clean": ": >.git/cleaned; cat", "filter.y.process": ": >.git/processed; exit 1" };
        const root = filtered(config, [
          ["c", "ABC\n", "abc\n"],
          ["p", "ABC\n", "abc\n"],
        ]);
        cases.puts(root, { ".git/info/attributes": "c filter=x\np filter=y\n" });
        return root;
      }),
    );
    const paths = [`${root}/c`, `${root}/p`];
    const started = () => ["cleaned", "processed"].filter((name) => existsSync(`${root}/.git/${name}`));
    for (const said of ["{}", '{"filters":null}', '{"filters":1}', '{"filters":"true"}', '{"filters":false}']) {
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

  it("answers as git by a clean filter, before the line ends", async () => {
    const long = "0123456789abcde\n".repeat(20_000); // past what a pipe holds
    const root = cases.kept(() => {
      const root = filtered({ "filter.x.clean": UPPER }, [
        ["changed", "ABC\n", "abd\n"],
        ["crlf", "A\nB\n", "a\r\nb\r\n"],
        ["empty", "", ""],
        ["long", long.toUpperCase(), long],
        ["same", "ABC\n", "abc\n"],
      ]);
      cases.puts(root, { ".git/info/attributes": "* filter=x\ncrlf text\n" });
      return root;
    });
    const states = { changed: "modified", crlf: "clean", empty: "clean", long: "clean", same: "clean" } as const;
    await cases.expectStates(root, states, { env });
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M changed"]);
    expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBe("1\t1\tchanged\0");
    expect(await cases.expectDiff(root, { format: "patch" }, { env })).toContain("+ABD");
    expect((await cases.expectBlobIds(root, Object.keys(states), env))[4]).toBe(cases.blob(root, "ABC\n"));
  });

  it("answers as git by one process for all files of a call", async () => {
    const names = ["a", "b", "c", "d"];
    const root = cases.kept(() => {
      const root = filtered(
        { "filter.x.process": saying("all") },
        names.map((name): [string, string, string] => [name, name === "c" ? "XYZ\n" : "ABC\n", "abc\n"]),
      );
      cases.puts(root, { ".git/all": HELLO + ABC.repeat(20) });
      return root;
    });
    const repository = cases.repository(root, logging);
    const paths = names.map((name) => `${root}/${name}`);
    for (const [what, ask] of Object.entries({
      status: () => repository.status(paths),
      changes: () => repository.changes(),
      diff: () => repository.diff({ format: "numstat" }),
      blobIds: () => repository.blobIds(paths),
    })) {
      await ask();
      expect(logged().match(/^start /gm), what).toHaveLength(1);
      const asked = Array.from(logged().matchAll(/pathname=(.*)\n/g), ([, name]) => name);
      expect(asked, what).toEqual(names);
      writeFileSync(log, "");
    }
    await cases.expectStates(root, { a: "clean", b: "clean", c: "modified", d: "clean" }, { env });
    expect(await cases.expectChanges(root, undefined, { env })).toEqual([" M c"]);
    expect(await cases.expectDiff(root, { format: "numstat" }, { env })).toBe("1\t1\tc\0");
    await cases.expectBlobIds(root, names, env);
  });

  it("takes a file as it is on disk where its filter fails, has no answer where that is required", async () => {
    const root = cases.kept(() => {
      const root = filtered({}, [
        ["a", "ABC\n", "abc\n"],
        ["b", "ABC\n", "abc\n"],
        ["c", "ABC\n", "abc\n"],
      ]);
      const aborts = HELLO + ABC + packets("status=abort\n", null) + ABC;
      cases.puts(root, { ".git/aborts": aborts, ".git/broken": `${HELLO}zzzz` });
      return root;
    });
    const status = ["status", "--porcelain", "-z", "-uno", "--no-renames"];
    for (const [key, command, changed] of [
      ["clean", "exit 1", ["a", "b", "c"]],
      ["clean", `${UPPER}; kill -9 $$`, ["a", "b", "c"]],
      ["process", "exit 3", ["a", "b", "c"]],
      ["process", saying("aborts"), ["b", "c"]], // up at b, and asked no more
      ["process", saying("broken"), null], // git ends, the filter required or not
    ] as const) {
      for (const required of ["false", "true"]) {
        const asked = {
          env: {
            ...env,
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: `filter.x.${key}`,
            GIT_CONFIG_VALUE_0: command,
            GIT_CONFIG_KEY_1: "filter.x.required",
            GIT_CONFIG_VALUE_1: required,
          },
        };
        const names = required === "true" ? null : changed;
        const listed = (before: string) => names?.map((name) => `${before}${name}\0`).join("") ?? null;
        const what = `${command}, required ${required}`;
        const said = await cases.ask(root, status, asked.env);
        expect(said?.toString() ?? null, `git, ${what}`).toBe(listed(" M "));
        const changes = cases.repository(root, asked.env).changesSync({ untracked: "no" });
        expect(changes?.toString() ?? null, what).toBe(listed(" M "));
        expect(await cases.expectDiff(root, { format: "numstat" }, asked), what).toBe(listed("1\t1\t"));
      }
    }
  });

  it("starts none where the stat tells", () => {
    const root = cases.copied(cases.kept(() => filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]])));
    utimesSync(`${root}/f`, 1e9, 1e9);
    cases.askSync(root, ["update-index", "--refresh"], logging);
    writeFileSync(log, "");
    const repository = cases.repository(root, logging);
    expect(repository.statusSync([`${root}/f`])).toEqual(["clean"]);
    expect(repository.changesSync()?.toString()).toBe("");
    expect(repository.diffSync()?.toString()).toBe("");
    expect(logged()).toBe("");
  });

  it("gives the program's %f any name in the shell's quotes, and runs nothing of it", async () => {
    const odd = ["a b", "it's!", 'q"', "n\nl", "%f", "\\", "-dash"];
    const names = [...odd, "$(touch ran)", "`touch ran`", "'; touch ran; '", '"; touch ran; "'];
    const root = cases.kept(() =>
      filtered(
        { "filter.x.clean": "printf '<%%s><%%s>' %f %f; cat >/dev/null" },
        names.map((name): [string, string, string] => [name, `<${name}><${name}>`, "x\n"]),
      ),
    );
    await cases.expectStates(root, Object.fromEntries(names.map((name) => [name, "clean" as const])), { env });
    expect(existsSync(`${root}/ran`)).toBe(false);
  });

  it("finds a program on PATH, and gives it git's folder and environment", async () => {
    const root = cases.kept(() => {
      const root = filtered({ "filter.x.clean": "upper" }, [["s/f", "ABC\n", "abc\n"]]);
      const own = "^(_|SHLVL|PWD|OLDPWD|GIT_OPTIONAL_LOCKS)="; // a shell's, and what asks git to write no index
      const tells = `{ pwd; env | grep -vE '${own}' | sort; } >>"$FILTER_LOG"`;
      cases.puts(root, { ".git/bin/upper": `#!/bin/sh\n${tells}\nexec ${UPPER}\n` });
      chmodSync(`${root}/.git/bin/upper`, 0o755);
      return root;
    });
    const who = { GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@c", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@c" };
    const given = { ...logging, ...who, EXTRA: "a=b c", PATH: `${root}/.git/bin:${env["PATH"]}` }; // all git is told
    for (const folder of [root, `${root}/s`]) {
      writeFileSync(log, "");
      expect(cases.repository(folder, given).changesSync({ untracked: "no" })?.toString()).toBe("");
      const ours = logged();
      writeFileSync(log, "");
      expect(String(await cases.ask(folder, ["status", "--porcelain", "-z", "-uno"], given))).toBe("");
      expect(ours, folder).toBe(logged());
      expect(ours.split("\n")).toEqual(expect.arrayContaining([root, "EXTRA=a=b c"]));
    }
  });

  it("outlives a program that reads nothing, where SIGPIPE ends the process, and passes its stderr on", () => {
    const long = "0123456789abcde\n".repeat(70_000);
    const root = cases.kept(() =>
      filtered({ "filter.x.clean": "echo said >&2; exec <&-; echo A" }, [["f", "A\n", long]]),
    );
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const args = JSON.stringify({ mode: "git-filter-pipe", dir: root, name: "f" });
    const child = spawnSync(process.execPath, [helper, args], { encoding: "utf8", env, timeout: 20_000 });
    expect([child.signal, child.stdout, child.stderr]).toEqual([null, '[["clean"],["clean"]]\n', "said\nsaid\n"]);
  });

  it("answers calls at once, each with its own program, which ends with it", async () => {
    const root = cases.kept(() => {
      const root = filtered({ "filter.x.process": saying("all") }, [
        ["a", "ABC\n", "abc\n"],
        ["b", "XYZ\n", "abc\n"],
      ]);
      cases.puts(root, { ".git/all": HELLO + ABC.repeat(4) });
      return root;
    });
    const repository = cases.repository(root, logging);
    const run = async () => (await repository.changes({ untracked: "no" }))?.toString();
    expect(await Promise.all(Array.from({ length: 8 }, run))).toEqual(Array.from({ length: 8 }, () => " M b\0"));
    const told = logged();
    const pidsOf = (what: string) =>
      Array.from(told.matchAll(new RegExp(`${what} (\\d+)\n`, "g")), ([, pid]) => Number(pid)).sort((a, b) => a - b);
    const pids = pidsOf("start");
    expect(pids).toHaveLength(8);
    expect(pidsOf("end")).toEqual(pids);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0), "a zombie too would answer").toThrow("ESRCH");
    }
  });

  it("starts none for another user's repository, as git", async () => {
    const root = cases.kept(() => filtered({ "filter.x.clean": COUNTED }, [["f", "ABC\n", "abc\n"]]));
    const other = { ...logging, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
    const repository = cases.repository(root, other);
    expect(repository.statusSync([`${root}/f`])).toEqual(["unknown"]);
    expect([repository.changesSync(), repository.diffSync()]).toEqual([null, null]);
    expect(await cases.ask(root, ["status"], other)).toBeNull();
    expect(logged()).toBe("");
  });
});

it.runIf(isWindows)("starts no filter's program on Windows", () => {
  const root = cases.repo({ f: "ABC\n" });
  cases.git(root, "config", "filter.x.clean", "tr a-z A-Z");
  cases.puts(root, { ".gitattributes": "f filter=x\n", f: "abc\n" });
  expect(cases.repository(root).statusSync([`${root}/f`])).toEqual(["unknown"]);
});
