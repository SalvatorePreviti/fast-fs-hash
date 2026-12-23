import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";

import type { WatchOptions } from "fast-fs-hash";
import { GitRepository, Watcher } from "fast-fs-hash";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { binding } from "../../../packages/fast-fs-hash/src/core/init-native";
import { replayAskGit } from "../_replayed-git";
import { DEFAULT_BACKEND, WATCH_BACKENDS } from "./_backends";
import { buildRepo, git, GIT_ENV } from "./_git-repo";
import { collect, FAST, freshDir, seenIn, sleep, useWatchFolders, WINDOWS } from "./_watcher-kit";

useWatchFolders();

const OPTIONS = { ...FAST, gitignore: true, env: GIT_ENV } as const;

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A work tree with one commit, by its real path. */
function repo(): string {
  const dir = realpathSync(freshDir());
  buildRepo(dir);
  return dir;
}

/** A repository that takes what it read as it stays. */
function keeping(root: string): GitRepository {
  const repository = new GitRepository({ root, env: GIT_ENV, revalidate: false });
  onTestFinished(() => repository.dispose());
  return repository;
}

/** A watcher started, its baseline taken. */
async function watching(options: WatchOptions): Promise<Watcher> {
  const watcher = collect({ ...OPTIONS, ...options }).w;
  await watcher.start().flush();
  return watcher;
}

describe("a Watcher and the GitRepository objects on its work trees keep one set of ignore records", () => {
  it.each(WATCH_BACKENDS)(
    "has a revalidate: false repository read again the .gitignore an event told of: a folder's, the top's, a new one (%s)",
    async (backend) => {
      const dir = repo();
      put(`${dir}/sub/.gitignore`, "*.one\n");
      put(`${dir}/sub/deep/f.txt`, "f");
      put(`${dir}/bare/f.txt`, "f");
      const repository = keeping(dir);
      await repository.untracked(); // lists bare/ with no .gitignore
      const asked = ["sub/deep/x.one", "sub/deep/x.two", "bare/x.two", "x.top"].map((name) => join(dir, name));
      const answers = () => repository.isIgnoredSync(asked);
      expect(answers()).toEqual([true, false, false, false]);
      const w = await watching({ backend, paths: [dir] });
      put(`${dir}/sub/.gitignore`, "*.two\n# changed\n");
      await w.flush();
      expect(answers(), "a folder's").toEqual([false, true, false, false]);
      put(`${dir}/bare/.gitignore`, "*.two\n");
      await w.flush();
      expect(answers(), "a new one").toEqual([false, true, true, false]);
      put(`${dir}/.gitignore`, "*.top\n");
      await w.flush();
      expect(answers(), "the top's").toEqual([false, true, true, true]);
      rmSync(`${dir}/sub/.gitignore`);
      await w.flush();
      expect(answers(), "one removed").toEqual([false, false, true, true]);
    },
  );

  it("has it read again what lies in a folder made since it was asked about: none there then, or a link", async () => {
    const dir = repo();
    const names = WINDOWS ? ["none"] : ["none", "link"]; // git for Windows takes a link to nothing for none
    if (!WINDOWS) {
      symlinkSync("nowhere", `${dir}/link`);
    }
    const repository = keeping(dir);
    const asked = names.flatMap((name) => [join(dir, name, "in/x.two"), join(dir, name, "other/x.two")]);
    expect(repository.isIgnoredSync(asked)).not.toContain(true);
    const w = await watching({ paths: [dir] });
    rmSync(`${dir}/link`, { force: true });
    for (const name of names) {
      put(`${dir}/${name}/other/f.txt`, "f");
      put(`${dir}/${name}/in/.gitignore`, "*.two\n");
    }
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual(names.flatMap(() => [true, false]));
  });

  it.runIf(process.platform === "darwin")("tells of a folder whose name the disk holds decomposed", async () => {
    const dir = repo();
    const folder = `${dir}/${"é".normalize("NFD")}`;
    put(`${folder}/.gitignore`, "*.one\n");
    const repository = keeping(dir);
    const asked = [`${folder}/x.one`, `${folder}/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    const w = await watching({ paths: [dir] });
    put(`${folder}/.gitignore`, "*.two\n# changed\n");
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual([false, true]);
  });

  it.each([
    ["the file core.excludesFile names", "ign"],
    ["info/exclude", ".git/info/exclude"],
    ["a .gitignore the rules ignore", "sub/.gitignore"],
  ])("has it read again %s, which the watcher's root check finds changed", async (_, name) => {
    const dir = repo();
    git(dir, "config", "core.excludesFile", `${dir}/ign`);
    put(`${dir}/.gitignore`, "/sub/.gitignore\n");
    put(join(dir, name), "*.one\n");
    put(`${dir}/sub/f.txt`, "f");
    const repository = keeping(dir);
    const asked = [`${dir}/sub/x.one`, `${dir}/sub/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    const w = await watching({ paths: [dir] });
    put(join(dir, name), "*.two\n# changed\n");
    await expect.poll(() => repository.isIgnoredSync(asked)).toEqual([false, true]);
    // Its own at that check, which the repository may be ahead of: a file read as it was written is let go of early
    await expect.poll(() => asked.map((path) => w.isIgnored(path))).toEqual([false, true]);
  });

  it.each(WATCH_BACKENDS)(
    "has it read again info/exclude, changed between two root checks with the config, whose change drops the watcher's own read (%s)",
    async (backend) => {
      const dir = repo();
      put(`${dir}/ign`, "*.ign\n");
      put(`${dir}/.git/info/exclude`, "*.one\n");
      const repository = keeping(dir);
      const asked = [`${dir}/x.one`, `${dir}/x.two`];
      expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
      const w = await watching({ paths: [dir], backend });
      git(dir, "config", "core.excludesFile", `${dir}/ign`);
      put(`${dir}/.git/info/exclude`, "*.two\n# changed\n");
      await expect.poll(() => repository.isIgnoredSync(asked)).toEqual([false, true]);
      await expect.poll(() => [...asked, `${dir}/x.ign`].map((path) => w.isIgnored(path))).toEqual([false, true, true]);
    },
  );

  it.skipIf(WINDOWS)("has it read again info/exclude, changed before the root check finds the top moved", async () => {
    const dir = repo();
    const moved = `${dir}-moved`;
    put(`${dir}/.git/info/exclude`, "*.one\n");
    const w = await watching({ paths: [dir], backend: "poll" });
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    const repository = keeping(moved);
    const asked = [`${moved}/x.one`, `${moved}/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    put(`${moved}/.git/info/exclude`, "*.two\n# changed\n");
    await expect.poll(() => repository.isIgnoredSync(asked)).toEqual([false, true]);
    expect([`${dir}/x.one`, `${dir}/x.two`].map((path) => w.isIgnored(path))).toEqual([false, true]);
  });

  // No isIgnored() of the watcher's: the test's own read would have it tell
  it
    .skipIf(WINDOWS)
    .each(WATCH_BACKENDS.flatMap((backend) => [["before", backend] as const, ["after", backend] as const]))(
    "has it read again a nested info/exclude, changed %s an event that finds the top moved, and reports what it ignores (%s)",
    async (when, backend) => {
      const dir = repo();
      const moved = `${dir}-moved`;
      mkdirSync(`${dir}/nested`);
      buildRepo(`${dir}/nested`);
      put(`${dir}/nested/x.two`, "f");
      put(`${dir}/nested/.git/info/exclude`, "*.one\n");
      const { w, batches } = collect({ ...OPTIONS, paths: [dir], backend });
      await w.start().flush();
      renameSync(dir, moved);
      symlinkSync(moved, dir);
      const repository = keeping(`${moved}/nested`);
      const asked = [`${moved}/nested/x.one`, `${moved}/nested/x.two`];
      expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
      const change = () => put(`${moved}/nested/.git/info/exclude`, "*.two\n# changed\n");
      if (when === "before") {
        change();
      }
      put(`${dir}/sub/.gitignore`, "*.new\n");
      await w.flush();
      if (when === "after") {
        repository.isIgnoredSync(asked);
        change();
      }
      await expect.poll(() => repository.isIgnoredSync(asked), { timeout: 5000 }).toEqual([false, true]);
      await expect.poll(() => seenIn(dir, batches), { timeout: 5000 }).toContain("delete nested/x.two");
    },
  );

  it("has it read again each of 200 .gitignore files changed at once", async () => {
    const dir = repo();
    const count = 200;
    for (let i = 0; i < count; ++i) {
      put(`${dir}/d${i}/.gitignore`, "*.one\n");
    }
    const repository = keeping(dir);
    const asked = Array.from({ length: count }, (_, i) => join(dir, `d${i}`, "x.two"));
    expect(repository.isIgnoredSync(asked)).toEqual(asked.map(() => false));
    const w = await watching({ paths: [dir] });
    for (let i = 0; i < count; ++i) {
      put(`${dir}/d${i}/.gitignore`, "*.two\n# changed\n");
    }
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual(asked.map(() => true));
  });

  it("has it read again a .gitignore above the watched root, which the watcher's root check finds changed", async () => {
    const dir = repo();
    put(`${dir}/.gitignore`, "*.one\n");
    put(`${dir}/sub/f.txt`, "f");
    const repository = keeping(dir);
    const asked = [`${dir}/sub/x.one`, `${dir}/sub/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    await watching({ paths: [`${dir}/sub`] });
    put(`${dir}/.gitignore`, "*.two\n# changed\n");
    await expect.poll(() => repository.isIgnoredSync(asked)).toEqual([false, true]);
  });

  it("tells the nested repository's and the submodule's of a .gitignore in theirs", async () => {
    const dir = repo();
    const from = repo();
    git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", from, "module");
    mkdirSync(`${dir}/nested`);
    buildRepo(`${dir}/nested`);
    const w = await watching({ paths: [dir] });
    for (const name of ["module", "nested"]) {
      const repository = keeping(join(dir, name));
      const asked = [join(dir, name, "in/x.two")];
      expect(repository.isIgnoredSync(asked), name).toEqual([false]);
      put(join(dir, name, "in/.gitignore"), "*.two\n");
      await w.flush();
      expect(repository.isIgnoredSync(asked), name).toEqual([true]);
    }
  });

  it.skipIf(WINDOWS)(
    "shares them where the watcher's root is spelled through a link, and follows the link turned",
    async () => {
      const one = repo();
      const two = repo();
      put(`${one}/sub/.gitignore`, "*.one\n");
      put(`${two}/sub/.gitignore`, "*.two\n");
      const link = `${dirname(one)}/link`;
      symlinkSync(one, link);
      const [first, second] = [keeping(one), keeping(two)];
      const asked = (dir: string) => [`${dir}/sub/x.one`, `${dir}/sub/x.two`, `${dir}/sub/x.new`];
      expect(first.isIgnoredSync(asked(one))).toEqual([true, false, false]);
      expect(second.isIgnoredSync(asked(two))).toEqual([false, true, false]);
      const w = await watching({ paths: [link] });
      const judged = () => asked(link).map((path) => w.isIgnored(path));
      expect(judged()).toEqual([true, false, false]);
      put(`${one}/sub/.gitignore`, "*.new\n# changed\n");
      await w.flush();
      expect(judged()).toEqual([false, false, true]);
      expect(first.isIgnoredSync(asked(one))).toEqual([false, false, true]);
      symlinkSync(two, `${link}-next`);
      renameSync(`${link}-next`, link);
      await expect.poll(judged).toEqual([false, true, false]);
      put(`${two}/sub/.gitignore`, "*.one\n# changed\n");
      await expect.poll(judged).toEqual([true, false, false]);
      expect(second.isIgnoredSync(asked(two))).toEqual([true, false, false]);
    },
  );

  it.skipIf(WINDOWS)(
    "has the repository ask still whether a folder the watcher listed is one: git goes past no link",
    async () => {
      const dir = repo();
      put(`${dir}/sub/.gitignore`, "*.one\n");
      await sleep(100); // its stamp tells it unchanged from the first read on
      await watching({ paths: [dir] });
      const repository = new GitRepository({ root: dir, env: GIT_ENV });
      onTestFinished(() => repository.dispose());
      expect(repository.isIgnoredSync([`${dir}/sub/x.one`])).toEqual([true]);
      renameSync(`${dir}/sub`, `${dir}/moved`);
      symlinkSync("moved", `${dir}/sub`);
      expect(repository.isIgnoredSync([`${dir}/sub/x.one`])).toEqual([null]);
    },
  );

  it.skipIf(WINDOWS)(
    "judges by the .gitignore of a linked folder it follows, where a repository goes past no link",
    async () => {
      const dir = repo();
      put(`${dir}/sub/.gitignore`, "*.one\n");
      symlinkSync("sub", `${dir}/link`);
      await sleep(100);
      const repository = keeping(dir);
      const asked = `${dir}/link/x.one`;
      expect(repository.isIgnoredSync([asked])).toEqual([null]);
      const watcher = await watching({ paths: [dir], followSymlinks: true });
      expect(watcher.isIgnored(asked)).toBe(true);
      expect(repository.isIgnoredSync([asked])).toEqual([null]);
    },
  );

  it.skipIf(WINDOWS)("tells the tree the top leads to once a link took the place of a folder above it", async () => {
    const dir = repo();
    const moved = `${dir}-moved`;
    mkdirSync(`${dir}/in/top`, { recursive: true });
    buildRepo(`${dir}/in/top`);
    put(`${dir}/in/top/sub/.gitignore`, "*.one\n");
    const w = await watching({ paths: [`${dir}/in/top`], backend: "poll" });
    renameSync(`${dir}/in`, moved);
    symlinkSync(moved, `${dir}/in`);
    const repository = keeping(`${moved}/top`);
    const asked = [`${moved}/top/sub/x.one`, `${moved}/top/sub/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    put(`${dir}/in/top/sub/.gitignore`, "*.two\n# changed\n");
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual([false, true]);
  });

  it.skipIf(WINDOWS)("has it read again what it read through a link that became a folder", async () => {
    const dir = repo();
    put(`${dir}/target/other/.gitignore`, "*.one\n");
    symlinkSync("target", `${dir}/link`);
    const repository = keeping(dir);
    const asked = [`${dir}/link/other/x.one`, `${dir}/link/in/x.two`];
    expect(repository.isIgnoredSync(asked), "git goes past no link").toEqual([null, null]);
    const w = await watching({ paths: [dir] });
    rmSync(`${dir}/link`);
    put(`${dir}/link/other/f.txt`, "f");
    put(`${dir}/link/in/.gitignore`, "*.two\n");
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual([false, true]);
  });

  it("has it read again a folder asked in other letters, where the volume takes them", async (context) => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, "*.one\n");
    context.skip(!existsSync(`${dir}/SUB`), "a case-sensitive volume");
    const repository = keeping(dir);
    const asked = [`${dir}/SUB/x.one`, `${dir}/SUB/x.two`];
    expect(repository.isIgnoredSync(asked)).toEqual([true, false]);
    const w = await watching({ paths: [dir] });
    put(`${dir}/sub/.gitignore`, "*.two\n# changed\n");
    await w.flush();
    expect(repository.isIgnoredSync(asked)).toEqual([false, true]);
  });

  it("has it read a .gitignore made in a folder a walk listed none in", async () => {
    const dir = repo();
    put(`${dir}/sub/tracked`, "t");
    put(`${dir}/sub/x.one`, "f");
    git(dir, "add", "sub/tracked");
    const repository = keeping(dir);
    const untracked = async () =>
      String(await repository.untracked())
        .split("\0")
        .filter(Boolean);
    expect(await untracked()).toEqual(["sub/x.one"]);
    const w = await watching({ paths: [dir] });
    put(`${dir}/sub/.gitignore`, "*.one\n");
    await w.flush();
    expect(repository.isIgnoredSync([`${dir}/sub/x.one`])).toEqual([true]);
    expect(await untracked()).toEqual(["sub/.gitignore"]);
  });

  it.skipIf(WINDOWS)("tells the tree a link leads to once it took the place of the top's own folder", async () => {
    const dir = repo();
    const moved = `${dir}-moved`;
    mkdirSync(`${dir}/nested`);
    buildRepo(`${dir}/nested`);
    const names = ["sub", "nested/in"];
    for (const name of names) {
      put(join(dir, name, ".gitignore"), "*.one\n");
    }
    const w = await watching({ paths: [dir], backend: "poll" });
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    const answers = names.map((name) => {
      const repository = keeping(dirname(join(moved, name)));
      const asked = [join(moved, name, "x.one"), join(moved, name, "x.two")];
      return () => repository.isIgnoredSync(asked);
    });
    expect(answers.map((ask) => ask())).toEqual(names.map(() => [true, false]));
    await sleep(700); // past a root check
    for (const name of names) {
      put(join(dir, name, ".gitignore"), "*.two\n# changed\n");
    }
    await w.flush();
    expect(answers.map((ask) => ask())).toEqual(names.map(() => [false, true]));
  });

  it("tells the repository of a worker thread, whose exit leaves the watcher's answers", async () => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, "*.one\n");
    const w = await watching({ paths: [dir] });
    const asked = [`${dir}/sub/x.one`, `${dir}/sub/x.two`];
    const workerData = { mode: "git-ignored-kept", root: dir, env: { ...GIT_ENV }, asked };
    const worker = new Worker(new URL("../_worker-thread-helper.mjs", import.meta.url), { workerData });
    onTestFinished(() => void worker.terminate());
    expect(await once(worker, "message")).toEqual([[true, false]]);
    put(`${dir}/sub/.gitignore`, "*.two\n# changed\n");
    await w.flush();
    worker.postMessage("again");
    expect(await once(worker, "message")).toEqual([[false, true]]);
    await worker.terminate();
    expect(asked.map((path) => w.isIgnored(path))).toEqual([false, true]);
    put(`${dir}/sub/.gitignore`, "*.one\n");
    await w.flush();
    expect(asked.map((path) => w.isIgnored(path))).toEqual([true, false]);
  });

  it("stays right on each side when the other lets go or forgets; a closed watcher tells of nothing", async () => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, "*.one\n");
    const asked = [`${dir}/sub/x.one`, `${dir}/sub/x.two`];
    const w = await watching({ paths: [dir] });
    const judged = () => asked.map((path) => w.isIgnored(path));
    const gone = new GitRepository({ root: dir, env: GIT_ENV });
    expect(gone.isIgnoredSync(asked)).toEqual([true, false]);
    gone.clear();
    expect(judged(), "after clear()").toEqual([true, false]);
    gone.dispose();
    put(`${dir}/sub/.gitignore`, "*.two\n# changed\n");
    await w.flush();
    expect(judged(), "after dispose()").toEqual([false, true]);
    const repository = keeping(dir);
    expect(repository.isIgnoredSync(asked)).toEqual([false, true]);
    const other = await watching({ paths: [repo()] });
    await w.close();
    put(`${dir}/sub/.gitignore`, "*.one\n");
    await sleep(700); // past the next root check of a watcher left open
    await other.flush();
    expect(repository.isIgnoredSync(asked), "as read").toEqual([false, true]);
    repository.clear();
    expect(repository.isIgnoredSync(asked), "read again").toEqual([true, false]);
  });

  it("answers by a config changed under the watcher while a revalidate: false repository keeps the one it read", async () => {
    const dir = repo();
    put(`${dir}/ign`, "*.one\n");
    const w = await watching({ paths: [dir] });
    const repository = keeping(dir);
    const checking = new GitRepository({ root: dir, env: { ...GIT_ENV, TZ: "UTC-3" } }); // keeps its own answers
    onTestFinished(() => checking.dispose());
    expect(checking.isIgnoredSync([`${dir}/x.one`])).toEqual([false]);
    expect(repository.isIgnoredSync([`${dir}/x.one`])).toEqual([false]);
    git(dir, "config", "core.excludesFile", `${dir}/ign`);
    expect(checking.isIgnoredSync([`${dir}/x.one`]), "one that checks").toEqual([true]);
    await expect.poll(() => w.isIgnored(`${dir}/x.one`)).toBe(true);
    expect(repository.isIgnoredSync([`${dir}/x.one`])).toEqual([false]);
  });

  // git, started through a link, spells its folder by PWD alone; a watcher as its root is given
  it.skipIf(WINDOWS).each([["the watcher's"], ["the repository's"]])(
    "answers each by its own spelling of the root under includeIf gitdir:, %s read first",
    (first) => {
      const dir = repo();
      const link = `${dir}-link`;
      symlinkSync(dir, link);
      put(`${dir}-home/ign`, "*.log\n");
      put(`${dir}-home/inc`, `[core]\n\texcludesFile = ${dir}-home/ign\n`);
      put(`${dir}-home/cfg`, `[includeIf "gitdir:${link}/"]\n\tpath = inc\n`);
      const answers = [
        { root: link, PWD: link },
        { root: link, PWD: undefined },
        { root: dir, PWD: dir },
        { root: dir, PWD: undefined },
      ].map(({ root, PWD }) => {
        const env = { ...GIT_ENV, GIT_CONFIG_GLOBAL: `${dir}-home/cfg`, PWD };
        const watcher = (): unknown => {
          const w = new Watcher({ paths: [root], gitignore: true, env });
          onTestFinished(() => w.close());
          return w.isIgnored(join(root, "x.log"));
        };
        const repository = (): unknown => {
          const asked = new GitRepository({ root, env });
          onTestFinished(() => asked.dispose());
          return asked.isIgnoredSync([join(root, "x.log")])?.[0];
        };
        const watcherFirst = first === "the watcher's" ? watcher() : undefined;
        const answer = repository();
        const said = replayAskGit(root, ["check-ignore", "x.log"], env).code === 0;
        return { watcher: watcherFirst ?? watcher(), repository: answer, git: said };
      });
      expect(answers).toEqual([
        { watcher: true, repository: true, git: true },
        { watcher: true, repository: false, git: false },
        { watcher: false, repository: false, git: false },
        { watcher: false, repository: false, git: false },
      ]);
    },
  );

  it.skipIf(WINDOWS)(
    "answers by the system file of the git now on PATH, not by the one another found before",
    async () => {
      const dir = repo();
      const bin = realpathSync(freshDir());
      const install = (name: string) => {
        put(`${bin}/${name}/ign`, `*.${name}\n`);
        put(`${bin}/${name}/etc/gitconfig`, `[core]\n\texcludesFile = ${bin}/${name}/ign\n`);
        put(`${bin}/${name}/bin/git`, "\u{7f}ELF"); // a program, never run
        chmodSync(`${bin}/${name}/bin/git`, 0o755);
      };
      const { GIT_CONFIG_NOSYSTEM: _, ...rest } = GIT_ENV;
      const env = { ...rest, PATH: `${bin}/new/bin:${bin}/old/bin` };
      const at = (root: string) => {
        const repository = new GitRepository({ root, env });
        onTestFinished(() => repository.dispose());
        return repository;
      };
      const asked = (repository: GitRepository) => repository.isIgnoredSync([`${dir}/x.old`, `${dir}/x.new`]);
      install("old");
      await sleep(50); // a config read within the file system's tick of its write is read again, whatever git is on PATH
      const before = at(dir);
      expect(asked(before)).toEqual([true, false]);
      install("new");
      mkdirSync(`${dir}/sub`);
      expect(asked(at(`${dir}/sub`)), "made since").toEqual([false, true]);
      expect(asked(before), "as found").toEqual([true, false]);
      before.clear();
      expect(asked(before), "cleared").toEqual([false, true]);
    },
  );

  it.skipIf(WINDOWS).each<[string, own: boolean, dotGit: string | null, commondir?: string]>([
    ["a .git link", false, null],
    ["a link the path in a .git file goes through", false, "cur"],
    ["a link the path in a commondir goes through", true, "own", "cur"],
    ["a link GIT_COMMON_DIR goes through", true, "own"],
  ])("answers by the repository %s was turned to, whose config looks the same", async (_, own, dotGit, commondir) => {
    const dir = repo();
    const stamp = new Date(1_700_000_000_000);
    for (const name of ["one", "two"]) {
      cpSync(`${dir}/.git`, `${dir}-${name}`, { recursive: true });
      put(`${dir}/ign-${name}`, `*.${name}\n`);
      git(dir, "--git-dir", `${dir}-${name}`, "config", "core.excludesFile", `${dir}/ign-${name}`);
      utimesSync(`${dir}-${name}/config`, stamp, stamp);
    }
    if (own) {
      mkdirSync(`${dir}-own`);
      cpSync(`${dir}/.git/HEAD`, `${dir}-own/HEAD`);
    }
    if (commondir) {
      put(`${dir}-own/commondir`, `${dir}-${commondir}\n`);
    }
    rmSync(`${dir}/.git`, { recursive: true });
    const link = dotGit === null ? `${dir}/.git` : `${dir}-cur`;
    symlinkSync(`${dir}-one`, link);
    if (dotGit !== null) {
      put(`${dir}/.git`, `gitdir: ${dir}-${dotGit}\n`);
    }
    await sleep(50); // a file read within the file system's tick of its write is read again, whatever it is
    const byEnv = own && !commondir;
    const env = byEnv ? { ...GIT_ENV, GIT_COMMON_DIR: `${dir}-cur` } : GIT_ENV;
    const repository = new GitRepository({ root: dir, env });
    onTestFinished(() => repository.dispose());
    const w = byEnv ? null : await watching({ paths: [dir], backend: "poll" }); // which takes no GIT_COMMON_DIR
    const asked = [`${dir}/x.one`, `${dir}/x.two`];
    const judged = () => w && asked.map((path) => w.isIgnored(path));
    const check = (answer: boolean[]) => {
      const said = replayAskGit(dir, ["check-ignore", ...asked], env).out;
      expect(asked.map((path) => said.includes(path))).toEqual(answer);
      expect(repository.isIgnoredSync(asked), "the repository's").toEqual(answer);
    };
    check([true, false]);
    expect(judged()).toEqual(w && [true, false]);
    symlinkSync(`${dir}-two`, `${dir}-turned`);
    renameSync(`${dir}-turned`, link);
    check([false, true]);
    await expect.poll(judged).toEqual(w && [false, true]);
  });

  // A root check asks whose the git directory a .git file names is (safe.directory), by that file and the commondir
  it.each([
    ["a main work tree", 0],
    ["a linked one", 2],
    ["a submodule", 2],
  ])(
    "reads nothing for a call that finds all as it was, nor the config again for a root check: %s",
    async (kind, asked) => {
      const main = repo();
      let dir = main;
      if (kind === "a linked one") {
        dir = `${main}-linked`;
        git(main, "worktree", "add", "-q", "--detach", dir);
      } else if (kind === "a submodule") {
        dir = `${main}/sub`;
        mkdirSync(`${main}/.git/modules`);
        mkdirSync(dir);
        git(dir, "init", "-q", "--separate-git-dir", "../.git/modules/sub");
        put(`${dir}/.git`, "gitdir: ../.git/modules/sub\n"); // as git submodule writes it
      }
      await sleep(50); // past the file system's tick, within which a file read is read again
      const repository = new GitRepository({ root: dir, env: GIT_ENV });
      onTestFinished(() => repository.dispose());
      const w = await watching({ paths: [dir] });
      const ask = () => [w.isIgnored(`${dir}/x`), ...repository.isIgnoredSync([`${dir}/x`])];
      const answer = ask();
      const before = binding.gitReadsForTests();
      expect(before).toBeGreaterThan(0);
      expect(ask()).toEqual(answer);
      expect(binding.gitReadsForTests() - before, "a kept call").toBe(0);
      const start = performance.now();
      await sleep(1200); // two root checks
      const checks = Math.ceil((performance.now() - start) / 500);
      expect(binding.gitReadsForTests() - before, "the root checks").toBeLessThanOrEqual(asked * checks);
    },
  );

  it("reads a config git fails on by its text once, and no more at a root check", async () => {
    const dir = repo();
    appendFileSync(`${dir}/.git/config`, "[broken\n");
    await sleep(50); // past the file system's tick, within which a file read is read again
    const w = await watching({ paths: [dir] });
    expect(w.isIgnored(`${dir}/x`)).toBe(false);
    const before = binding.gitReadsForTests();
    expect(before).toBeGreaterThan(0);
    await sleep(1200); // two root checks
    expect(binding.gitReadsForTests()).toBe(before);
  });
});

it.skipIf(WINDOWS || process.getuid?.() === 0)("reads an included config file again until it opens", async () => {
  const dir = repo();
  put(`${dir}/ign`, "*.x\n");
  put(`${dir}/inc`, `[core]\n\texcludesFile = ${dir}/ign\n`);
  git(dir, "config", "include.path", `${dir}/inc`);
  chmodSync(`${dir}/inc`, 0);
  await sleep(50); // past the file system's tick, within which a file read is read again
  const w = await watching({ paths: [dir], backend: "poll" });
  expect(w.isIgnored(`${dir}/a.x`)).toBe(false);
  chmodSync(`${dir}/inc`, 0o644); // its stamp but for the ctime, which a root check leaves out
  await expect.poll(() => w.isIgnored(`${dir}/a.x`)).toBe(true);
});

describe("the memory a Watcher tells JS of", () => {
  setFlagsFromString("--expose-gc");
  const collectGarbage: () => void = runInNewContext("gc");
  const external = async () => {
    for (let i = 0; i < 3; ++i) {
      collectGarbage();
      await sleep(1);
    }
    return binding.externalMemoryForTests();
  };
  const LINES = 20_000;
  const near = (got: number, wanted: number, what: string) =>
    expect(Math.abs(got - wanted), what).toBeLessThan(LINES * 20);
  // A root check that finds the records in use tells at the next one, half a second later or more on a busy machine
  /** The figure once a watcher's records are told, on top of `before`. */
  const toldAfter = async (before: number): Promise<number> => {
    let now = before;
    await expect
      .poll(async () => (now = await external()) - before, { timeout: 10_000, message: "told" })
      .toBeGreaterThan(LINES * 40);
    return now;
  };
  const comesNear = (wanted: number, what: string) =>
    expect
      .poll(async () => Math.abs((await external()) - wanted), { timeout: 10_000, message: what })
      .toBeLessThan(LINES * 20);

  it.each([
    ["ignore records", "sub/.gitignore", "", true],
    ["config", ".git/config", "[a]\n", false],
  ])("is its %s, once with a repository on the tree, given back at close", async (_, file, head, ignored) => {
    const dir = repo();
    put(`${dir}/sub/f.txt`, "f");
    put(`${dir}/${file}`, head + Array.from({ length: LINES }, (__, i) => `name${i}\n`).join(""));
    await sleep(100); // older than its first read by more than a tick, so that its stamp tells it unchanged
    const before = await external();
    const w = await watching({ paths: [dir] });
    const one = await toldAfter(before);
    const repository = new GitRepository({ root: dir, env: GIT_ENV });
    expect(repository.isIgnoredSync([`${dir}/sub/name7`])).toEqual([ignored]);
    near(await external(), one, "one copy with the repository's");
    const second = await watching({ paths: [dir] });
    near(await external(), one, "one copy with another watcher's");
    await second.close();
    await w.close();
    near(await external(), one, "the repository holds them");
    repository.dispose();
    near(await external(), before, "given back with the last");
  });

  it("is one copy again once each repository asked after a clear() of one", async () => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
    await sleep(100); // as above
    const [first, second] = [keeping(dir), new GitRepository({ root: `${dir}/sub`, env: GIT_ENV, revalidate: false })];
    onTestFinished(() => second.dispose());
    const ask = () => [first, second].map((one) => one.isIgnoredSync([`${dir}/sub/name7`]));
    expect(ask()).toEqual([[true], [true]]);
    const one = await external();
    first.clear();
    expect(ask()).toEqual([[true], [true]]);
    near(await external(), one, "one copy");
  });

  it("is one copy of a folder two repositories read at once", async () => {
    const dir = repo();
    const folders = Array.from({ length: 10 }, (_, i) => `${dir}/sub${i}`);
    for (const folder of folders) {
      put(`${folder}/.gitignore`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
    }
    await sleep(100); // as above
    const [first, second] = [keeping(dir), new GitRepository({ root: folders[0], env: GIT_ENV, revalidate: false })];
    onTestFinished(() => second.dispose());
    const before = await external();
    expect([first, second].map((one) => one.isIgnoredSync([`${folders[0]}/name7`]))).toEqual([[true], [true]]);
    const one = (await external()) - before;
    for (const folder of folders.slice(1)) {
      const pooled = second.isIgnored([`${folder}/name7`]);
      expect([first.isIgnoredSync([`${folder}/name7`]), await pooled]).toEqual([[true], [true]]);
    }
    near((await external()) - before, one * folders.length, "one copy of each");
  });

  /** Reads `dir`/sub on the pool in another repository, runs `meanwhile` `ms` after it was asked, and disposes of it:
   *  whether it was not answered then. */
  const during = async (dir: string, ms: number, meanwhile: () => void) => {
    // Its own folder's config, so that its first read takes nothing the other's calls wait for
    const other = new GitRepository({ root: `${dir}/other`, env: GIT_ENV, revalidate: false });
    const pooled = other.isIgnored([`${dir}/sub/name7`]);
    let under = true;
    void pooled.finally(() => {
      under = false;
    });
    await sleep(ms);
    const met = under;
    meanwhile();
    await pooled;
    other.dispose();
    return met;
  };
  // A read of so many lines takes tens of milliseconds: one of the moments falls into it
  const many = Array.from({ length: LINES * 20 }, (_, i) => `name${i}\n`).join("");
  const moments = [1, 5, 10, 20, 30, 45, 60];

  it("answers by the new rules of a folder whose file is replaced while another repository reads it", async () => {
    const dir = repo();
    mkdirSync(`${dir}/other`);
    const answers: unknown[] = [];
    for (const ms of moments) {
      put(`${dir}/sub/.gitignore`, many);
      put(`${dir}/next`, `${many}!name7\n`);
      const first = keeping(dir);
      await during(dir, ms, () => {
        renameSync(`${dir}/next`, `${dir}/sub/.gitignore`);
        answers.push(first.isIgnoredSync([`${dir}/sub/name7`])?.[0]);
      });
      first.dispose();
    }
    expect(answers).toEqual(moments.map(() => false));
  });

  it("keeps a folder's records for the next repository, once the one that read them is gone", async () => {
    const dir = repo();
    mkdirSync(`${dir}/other`);
    put(`${dir}/sub/.gitignore`, many);
    await sleep(100); // as above: its stamp tells it unchanged
    const first = keeping(dir);
    expect(first.isIgnoredSync([`${dir}/f`])).toEqual([false]);
    const before = await external();
    await during(dir, 0, () => {});
    expect((await external()) - before).toBeGreaterThan(LINES * 40);
  });

  it("keeps nothing of a folder whose read a clear() met", async () => {
    const dir = repo();
    mkdirSync(`${dir}/other`);
    put(`${dir}/sub/.gitignore`, many);
    const first = keeping(dir);
    expect(first.isIgnoredSync([`${dir}/f`])).toEqual([false]);
    const before = await external();
    // A read that began after the clear() is rightly kept, and one that had ended says nothing: rounds until one met it
    const met = async (round: number) => {
      const under = await during(dir, 1 + (round % 4), () => {
        first.clear();
        first.isIgnoredSync([`${dir}/f`]); // holds the tree's records again, as clear() let go of them
      });
      return under && (await external()) - before < LINES * 20;
    };
    let round = 0;
    while (round < 30 && !(await met(round))) {
      first.clear();
      first.isIgnoredSync([`${dir}/f`]);
      ++round;
    }
    expect(round).toBeLessThan(30);
  });

  it("is one copy of a core.excludesFile the work trees below one root share", async () => {
    const dir = repo();
    const trees = ["one", "two", "three", "four"].map((name) => join(dir, name));
    put(`${dir}/ign`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
    for (const tree of trees) {
      mkdirSync(tree);
      buildRepo(tree);
      git(tree, "config", "core.excludesFile", `${dir}/ign`);
    }
    const before = await external();
    const first = await watching({ paths: trees.slice(0, 1) });
    const one = await toldAfter(before);
    await first.close();
    await watching({ paths: trees });
    await comesNear(one, "the four's");
  });

  it.skipIf(WINDOWS)(
    "is one copy again once the root check finds a link in the place of the top's folder",
    async () => {
      const dir = repo();
      const moved = `${dir}-moved`;
      put(`${dir}/sub/.gitignore`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
      await sleep(100); // as above
      const before = await external();
      await watching({ paths: [dir], backend: "poll" });
      const one = await toldAfter(before);
      renameSync(dir, moved);
      symlinkSync(moved, dir);
      expect(keeping(moved).isIgnoredSync([`${moved}/sub/name7`])).toEqual([true]);
      // Before any await, as the watcher lets the old tree's go at a tick
      expect(binding.externalMemoryForTests() - one, "a copy of each tree's").toBeGreaterThan(LINES * 40);
      await comesNear(one, "one copy");
    },
  );

  it.each(
    // kqueue reads each .gitignore from its folder's descriptor, a copy of its own
    WATCH_BACKENDS.filter((backend) => (backend === "default" ? DEFAULT_BACKEND : backend) !== "kqueue"),
  )("is one copy once .git was moved away and back, and told whole (%s)", async (backend) => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
    await sleep(100); // as above
    const before = await external();
    const w = await watching({ paths: [dir], backend });
    expect(w.isIgnored(`${dir}/sub/name7`)).toBe(true);
    const one = await toldAfter(before);
    renameSync(`${dir}/.git`, `${dir}-git`);
    onTestFinished(() => rmSync(`${dir}-git`, { recursive: true, force: true }));
    await w.flush();
    expect(w.isIgnored(`${dir}/sub/name7`), "no work tree").toBe(false);
    renameSync(`${dir}-git`, `${dir}/.git`);
    await w.flush();
    expect(w.isIgnored(`${dir}/sub/name7`), "a work tree again").toBe(true);
    await sleep(600); // a root check tells JS of the new work tree
    await comesNear(one, "the watcher's");
    expect(keeping(dir).isIgnoredSync([`${dir}/sub/name7`])).toEqual([true]);
    near(await external(), one, "one copy with the repository's");
  });

  it.each(
    // kqueue reads each .gitignore from its folder's descriptor, a copy of its own
    WATCH_BACKENDS.filter((backend) => (backend === "default" ? DEFAULT_BACKEND : backend) !== "kqueue").flatMap(
      (backend) => [["itself", backend] as const, ["a link to it", backend] as const].slice(0, WINDOWS ? 1 : 2),
    ),
  )("is one copy where the watcher looks between the top's folder going and %s coming (%s)", async (what, backend) => {
    const dir = repo();
    const moved = `${dir}-moved`;
    put(`${dir}/sub/.gitignore`, Array.from({ length: LINES }, (_, i) => `name${i}\n`).join(""));
    await sleep(100); // as above
    const before = await external();
    const w = await watching({ paths: [dir], backend });
    const one = await toldAfter(before);
    const root = what === "itself" ? dir : moved;
    const repository = keeping(root);
    const ask = () => expect(repository.isIgnoredSync([`${root}/sub/name7`])).toEqual([true]);
    if (root === dir) {
      ask();
    }
    renameSync(dir, moved);
    await w.flush(); // tells sub/.gitignore gone
    if (root === dir) {
      renameSync(moved, dir);
    } else {
      ask();
      symlinkSync(moved, dir);
    }
    await w.flush(); // tells it new, though it is as it was
    expect(w.isIgnored(`${dir}/sub/name7`)).toBe(true);
    await sleep(600); // a root check tells JS of the work tree the root leads to now
    await comesNear(one, "one copy with the repository's");
    repository.dispose();
    rmSync(`${dir}/sub`, { recursive: true });
    await w.flush();
    await comesNear(before, "given back with the folder");
  });
});
