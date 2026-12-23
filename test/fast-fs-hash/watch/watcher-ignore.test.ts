import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import type { WatchBatch } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

import { IN_ONE_TICK } from "../_in-one-tick";
import { replayAskGit } from "../_replayed-git";
import { WATCH_BACKENDS } from "./_backends";
import { renameSync } from "./_fs-steps";
import { git, GIT_ENV } from "./_git-repo";
import { waitFor } from "./_wait-for";
import {
  CASE_INSENSITIVE,
  WINDOWS,
  watchers,
  freshDir,
  toPosix,
  collect,
  startCollect,
  has,
  seenIn,
  netIn,
  backendKit,
  useWatchFolders,
} from "./_watcher-kit";

useWatchFolders();

for (const backend of WATCH_BACKENDS) {
  const { label, opts } = backendKit(backend);

  describe(`Watcher [${label}] — ignore rules`, () => {
    /** Every event so far, `type path` relative to `dir`, sorted. */
    const relEvents = (batches: WatchBatch[], dir: string) =>
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort();

    it("ignores glob-matched paths", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "vendor"), { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignore: ["**/vendor/**"] }));

      writeFileSync(join(dir, "vendor", "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(dir, "vendor", "junk.js"))).toBe(false);
    });

    it("ignores a name ignoreRules give at any depth", async () => {
      const dir = freshDir();
      const nested = join(dir, "sub", "vendor");
      mkdirSync(nested, { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["vendor"] }));

      writeFileSync(join(nested, "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(nested, "junk.js"))).toBe(false);
    });

    it("matches a relative ignore glob under every root covering a path, in either order of nested roots", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "gen"), { recursive: true });
      for (const paths of [
        [sub, dir],
        [dir, sub],
      ]) {
        const { w, batches } = collect(opts({ paths, ignore: ["sub/gen/**"] }));
        await w.start().flush();
        const tag = basename(paths[0]);
        writeFileSync(join(sub, "gen", `out-${tag}.js`), "x");
        writeFileSync(join(sub, `kept-${tag}.txt`), "k");
        await w.flush();
        expect(has(batches, join(sub, `kept-${tag}.txt`), "create")).toBe(true);
        expect(has(batches, join(sub, "gen", `out-${tag}.js`))).toBe(false);
        void w.close();
      }
    });

    it("matches ignore globs relative to each of several unrelated roots, in folders made after start", async () => {
      const dir = freshDir();
      const roots = [join(dir, "ab"), join(dir, "a"), join(dir, "n", "m")]; // "a" prefixes "ab"; "n/m" is deeper
      for (const r of roots) {
        mkdirSync(r, { recursive: true });
      }
      const batches = await startCollect(opts({ paths: roots, ignore: ["gen/*.js"] }));

      for (const r of roots) {
        mkdirSync(join(r, "gen"));
        writeFileSync(join(r, "gen", "out.js"), "x");
        writeFileSync(join(r, "gen", "kept.txt"), "k");
      }
      await watchers[watchers.length - 1].flush();

      for (const r of roots) {
        expect(has(batches, join(r, "gen", "kept.txt"), "create")).toBe(true);
        expect(has(batches, join(r, "gen", "out.js"))).toBe(false);
      }
    });

    it("ignores a relative ignore path under each of nested roots", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(dir, "dist"), { recursive: true });
      mkdirSync(join(sub, "dist"), { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, sub], ignore: ["dist"] }));

      writeFileSync(join(dir, "dist", "a.js"), "x");
      writeFileSync(join(sub, "dist", "b.js"), "x");
      writeFileSync(join(sub, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt"]);
    });

    it("never watches again what ignore names under an outer root, whatever ignoreRules negate at an inner one", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "out"), { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, sub], ignore: ["sub/out"], ignoreRules: ["!out"] }));

      writeFileSync(join(sub, "out", "x.txt"), "x");
      writeFileSync(join(sub, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt"]);
    });

    it.skipIf(process.platform === "win32")(
      "ignores a relative ignore path ending in a backslash and a space by that name",
      async () => {
        const dir = freshDir();
        const batches = await startCollect(opts({ paths: dir, ignore: ["x\\ "] }));

        writeFileSync(join(dir, "x\\ "), "x");
        writeFileSync(join(dir, "x\\"), "x");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create x\\"]);
      },
    );

    it("watches a nested root's own removal inside a folder an ignore glob matches (directories: true)", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build"], directories: true }));

      rmSync(inner, { recursive: true });
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["delete build/x"]);
    });

    it("reports a nested file root's updates inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      const file = join(dir, "build", "f.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: [dir, file], ignore: ["**/build"] }));

      writeFileSync(file, "22");
      writeFileSync(join(dir, "build", "g.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update build/f.txt"]);
    });

    it("reports the files of a folder moved in as a nested root inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const other = join(dir, "other");
      mkdirSync(other);
      writeFileSync(join(other, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build", "other"] }));
      const w = watchers[watchers.length - 1];

      rmSync(inner, { recursive: true });
      await w.flush();
      renameSync(other, inner);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["create build/x/f.txt"]);
    });

    it("reports nothing under a root inside an ignored folder when setPaths() adds a root above both", async () => {
      const dir = freshDir();
      const a = join(dir, "a");
      const inner = join(a, "build", "x");
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: [a, inner], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([dir, a, inner]);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("reads a relative ignore path as a path under the root, its `.`, `..` and trailing `/` resolved", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "gen"));
      const batches = await startCollect(
        opts({ paths: dir, ignore: ["./dist/", "a/../gen", `../${basename(dir)}/x`] }),
      );

      writeFileSync(join(dir, "dist"), "x"); // `dist/` is the path `<root>/dist`, a file as well as a folder
      writeFileSync(join(dir, "gen", "b.js"), "x");
      writeFileSync(join(dir, "x"), "x"); // `..` leaves the root: it names nothing under it
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create x"]);
    });

    it.skipIf(WINDOWS).each(
      [
        { name: "is a symlink to it", links: "link", ignored: "link" },
        { name: "lies behind a symlink", links: "link", ignored: "link/in" },
        { name: "spells it in another case", links: undefined, ignored: "Real", insensitive: true },
      ].filter((c) => !c.insensitive || CASE_INSENSITIVE),
    )("reports the writes in a folder where an absolute ignore path $name", async ({ links, ignored }) => {
      const dir = freshDir();
      const file = join(dir, "real", "in", "f.txt");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "1");
      if (links !== undefined) {
        symlinkSync(join(dir, "real"), join(dir, links));
      }
      const batches = await startCollect(opts({ paths: dir, ignore: [join(dir, ignored)] }));

      writeFileSync(file, "22");
      await watchers[watchers.length - 1].flush();

      expect(netIn(dir, batches)).toEqual(["update real/in/f.txt"]);
    });

    it("watches a root listed inside node_modules, and nothing else of node_modules", async () => {
      const dir = freshDir();
      const pkg = join(dir, "node_modules", "pkg");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(dir, "node_modules", "other"));
      const batches = await startCollect(opts({ paths: [dir, pkg] }));

      writeFileSync(join(pkg, "index.js"), "x");
      writeFileSync(join(dir, "node_modules", "other", "index.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create kept.txt", "create node_modules/pkg/index.js"]);
    });

    it("ignores everything inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build", "deep"), { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: ["**/build"] }));

      writeFileSync(join(dir, "build", "out.js"), "x");
      writeFileSync(join(dir, "build", "deep", "out.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept.txt",
      ]);
    });

    it("watches a root setPaths() adds inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(inner, "h.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([dir, inner]);
      await w.flush();
      const added = relEvents(batches, dir); // the call makes build/x's files no longer ignored: created
      batches.length = 0;
      rmSync(join(inner, "f.txt"));
      writeFileSync(join(inner, "h.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect([added, relEvents(batches, dir)]).toEqual([
        ["create build/x/f.txt", "create build/x/h.txt"],
        ["create kept.txt", "delete build/x/f.txt", "update build/x/h.txt"],
      ]);
    });

    it.skipIf(process.platform === "win32")(
      "reports a folder an absolute ignore path names under one root through another root linked to it",
      async () => {
        const dir = freshDir();
        const real = join(dir, "real");
        const link = join(dir, "link");
        mkdirSync(join(real, "nm"), { recursive: true });
        symlinkSync(real, link);
        const batches = await startCollect(opts({ paths: [real, link], ignore: [join(real, "nm")] }));

        writeFileSync(join(real, "nm", "f.txt"), "x");
        writeFileSync(join(real, "kept.txt"), "k");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual([
          "create link/kept.txt",
          "create link/nm/f.txt",
          "create real/kept.txt",
        ]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "reports writes through a followed link into a folder a relative ignore path names, by the link's path",
      async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "nm", "pkg"), { recursive: true });
        symlinkSync(join(dir, "nm", "pkg"), join(dir, "lib"));
        const batches = await startCollect(opts({ paths: dir, followSymlinks: true, ignore: ["nm"] }));

        writeFileSync(join(dir, "nm", "pkg", "f.txt"), "x");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create lib/f.txt"]);
      },
    );

    it("reports a file addFiles() lists inside a folder a relative ignore path names", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "nm"));
      writeFileSync(join(dir, "nm", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["nm"] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(join(dir, "nm", "f.txt"));
      await w.flush();
      batches.length = 0;
      writeFileSync(join(dir, "nm", "f.txt"), "22");
      writeFileSync(join(dir, "nm", "g.txt"), "x");
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["update nm/f.txt"]);
    });

    it("watches a root inside a folder an ignore glob matches again when that folder is removed and recreated", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "build"), { recursive: true });
      await w.flush();
      mkdirSync(inner, { recursive: true });
      await w.flush();
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["create build/x/f.txt", "create kept.txt"]);
    });

    it("watches every listed file whatever relative ignore entries and rules say, and drops one an absolute ignore path holds", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "k"), { recursive: true });
      mkdirSync(join(dir, "build"), { recursive: true });
      mkdirSync(join(dir, "out"), { recursive: true });
      for (const f of ["k/a.txt", "build/out.js", "out/c.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      const batches = await startCollect(
        opts({
          files: ["k/a.txt", "build/out.js", "out/c.txt"].map((f) => join(dir, f)),
          ignore: ["**/build", "k/*.txt", "a.txt", join(dir, "out")],
          ignoreRules: ["*.txt", "build/"],
        }),
      );

      for (const f of ["k/a.txt", "build/out.js", "out/c.txt"]) {
        writeFileSync(join(dir, f), "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update build/out.js", "update k/a.txt"]);
    });

    it("reports a files-set member addFiles() lists inside a folder a relative ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "build", "out.js"), "1");
      const batches = await startCollect(opts({ files: [join(dir, "a.txt")], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(join(dir, "build", "out.js"));
      writeFileSync(join(dir, "a.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "22");
      await w.flush();

      expect(netIn(dir, batches)).toEqual(["update a.txt", "update build/out.js"]);
    });

    it.skipIf(WINDOWS)("reports a link that is a root inside a watched folder re-pointed as an update", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "22");
      const link = join(dir, "L");
      symlinkSync(join(dir, "a.txt"), link);
      const batches = await startCollect(opts({ paths: [dir, link] }));
      const w = watchers[watchers.length - 1];

      w.pause(); // the two steps delivered as one
      rmSync(link);
      symlinkSync(join(dir, "b.txt"), link);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["update L"]);
    });

    it("reports a listed folder made after start inside an ignored folder as a folder, nothing for an unlisted file in it", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      const sub = join(dir, "build", "sub");
      const batches = await startCollect(opts({ paths: dir, files: [sub], ignore: ["**/build"], directories: true }));
      const w = watchers[watchers.length - 1];

      mkdirSync(sub);
      await w.flush();
      const made = relEvents(batches.splice(0), dir);
      writeFileSync(join(sub, "a.txt"), "1");
      await w.flush();

      expect({ made, file: relEvents(batches, dir) }).toEqual({ made: ["create build/sub"], file: [] });
    });

    it("ignores a pattern without a slash at any depth, in folders there at start and made after", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "old"));
      writeFileSync(join(dir, "old", "a.log"), "1");
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["*.log"] }));

      writeFileSync(join(dir, "old", "a.log"), "22");
      writeFileSync(join(dir, "b.log"), "1");
      mkdirSync(join(dir, "new", "deep"), { recursive: true });
      writeFileSync(join(dir, "new", "deep", "c.log"), "1");
      writeFileSync(join(dir, "new", "deep", "kept.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create new/deep/kept.txt"]);
    });

    it("ignores folders a pattern ending in a slash names, and not a file of that name", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      writeFileSync(join(dir, "build", "old.js"), "1");
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["build/"] }));

      writeFileSync(join(dir, "build", "old.js"), "22");
      mkdirSync(join(dir, "a", "build"), { recursive: true });
      writeFileSync(join(dir, "a", "build", "new.js"), "1");
      mkdirSync(join(dir, "b"));
      writeFileSync(join(dir, "b", "build"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create b/build"]);
    });

    it("watches a nested root linking to a file, named as a folder-only pattern", async () => {
      const dir = freshDir();
      const target = join(freshDir(), "t.txt");
      writeFileSync(target, "1");
      const link = join(dir, "build"); // a link: the outer root's walk does not follow it, the root does
      symlinkSync(target, link);
      const batches = await startCollect(opts({ paths: [dir, link], ignoreRules: ["build/"] }));

      writeFileSync(target, "22");
      await watchers[watchers.length - 1].flush();

      expect(netIn(dir, batches)).toEqual(["update build"]);
    });

    it("anchors a pattern holding a slash at its start or middle to the root", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "src", "gen"), { recursive: true });
      mkdirSync(join(dir, "deep", "src", "gen"), { recursive: true });
      mkdirSync(join(dir, "sub"));
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["/top.txt", "src/gen"] }));

      writeFileSync(join(dir, "top.txt"), "1");
      writeFileSync(join(dir, "sub", "top.txt"), "1");
      writeFileSync(join(dir, "src", "gen", "g.js"), "1");
      writeFileSync(join(dir, "deep", "src", "gen", "h.js"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create deep/src/gen/h.js", "create sub/top.txt"]);
    });

    it("anchors a pattern starting with a slash to the root, never to folders above it", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "src"));
      const top = `/${dir.split(/[\\/]/)[1]}`; // the first folder of the root's own path
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["/*", "!/src/", top, `${top}/**`] }));

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "src", "b.ts"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create src/b.ts"]);
    });

    // Windows forbids `*` and `?` in a name.
    it.skipIf(process.platform === "win32")(
      "ignores the folder an absolute path in ignore names, literally, glob characters in its path included",
      async () => {
        const dir = join(freshDir(), "b[1]*?");
        mkdirSync(join(dir, "x"), { recursive: true });
        mkdirSync(join(dir, "y"));
        const batches = await startCollect(opts({ paths: dir, ignore: [join(dir, "x")] }));

        writeFileSync(join(dir, "x", "a.txt"), "1");
        writeFileSync(join(dir, "y", "b.txt"), "1");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create y/b.txt"]);
      },
    );

    it("reads a relative ignore string as a path or glob from the root, as @parcel/watcher does", async () => {
      const dir = freshDir();
      for (const f of ["vendor", "sub/vendor"]) {
        mkdirSync(join(dir, f), { recursive: true });
      }
      const batches = await startCollect(opts({ paths: dir, ignore: ["vendor", "*.log"] }));

      for (const f of ["vendor/a.js", "sub/vendor/b.js", "a.log", "sub/c.log"]) {
        writeFileSync(join(dir, f), "1");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/c.log", "create sub/vendor/b.js"]);
    });

    it("never watches again what ignore names, whatever ignoreRules negate", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "out"));
      const batches = await startCollect(
        opts({ paths: dir, ignore: ["out", "*.tmp"], ignoreRules: ["!out", "!*.tmp"] }),
      );

      writeFileSync(join(dir, "out", "a.js"), "1");
      writeFileSync(join(dir, "b.tmp"), "1");
      writeFileSync(join(dir, "k.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create k.txt"]);
    });

    it("watches again what a later negated pattern names, unless a folder above it is ignored", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "out", "keep"), { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["*.log", "!keep.log", "out", "!out/keep"] }));

      writeFileSync(join(dir, "a.log"), "1");
      writeFileSync(join(dir, "keep.log"), "1");
      writeFileSync(join(dir, "out", "keep", "k.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create keep.log"]);
    });

    it("expands braces in a pattern, an escaped brace kept as it is", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ignore: ["*.{js,ts}", "\\{x,y\\}.md"] }));

      writeFileSync(join(dir, "a.js"), "1");
      writeFileSync(join(dir, "b.ts"), "1");
      writeFileSync(join(dir, "c.md"), "1");
      writeFileSync(join(dir, "{x,y}.md"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create c.md"]);
    });

    it("ignores node_modules and .git folders by default, node_modules watched again by a negation, .git never", async () => {
      const dir = freshDir();
      for (const f of ["node_modules/p", "a/node_modules/q", ".git", "a/.git"]) {
        mkdirSync(join(dir, f), { recursive: true });
      }
      const plain = await startCollect(opts({ paths: dir }));
      const negated = await startCollect(opts({ paths: dir, ignoreRules: ["!node_modules", "!.git", "!*/"] }));

      for (const f of ["node_modules/p/i.js", "a/node_modules/q/i.js", ".git/HEAD", "a/.git/HEAD", "kept.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      await watchers[watchers.length - 2].flush();
      await watchers[watchers.length - 1].flush();

      expect(relEvents(plain, dir)).toEqual(["create kept.txt"]);
      expect(relEvents(negated, dir)).toEqual([
        "create a/node_modules/q/i.js",
        "create kept.txt",
        "create node_modules/p/i.js",
      ]);
    });

    it("watches files-set members inside node_modules and .git (no default with files)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "node_modules", ".cache"), { recursive: true });
      mkdirSync(join(dir, ".git"));
      const members = [join(dir, "node_modules", ".cache", "c.bin"), join(dir, ".git", "HEAD")];
      for (const m of members) {
        writeFileSync(m, "1");
      }
      const batches = await startCollect(opts({ files: members }));

      for (const m of members) {
        writeFileSync(m, "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update .git/HEAD", "update node_modules/.cache/c.bin"]);
    });

    it("watches a files-set member that is a folder a folder-only rule names", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      writeFileSync(join(dir, "a.txt"), "1");
      const batches = await startCollect(
        opts({ files: [join(dir, "build"), join(dir, "a.txt")], directories: true, ignoreRules: ["build/"] }),
      );

      rmSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "22");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["delete build", "update a.txt"]);
    });

    it("delivers only the events filter returns true for, telling it each path's isDir", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "old.txt"), "1");
      const batches = await startCollect({
        ...opts({ paths: dir, directories: true }),
        debounceMs: 60_000,
        maxDebounceMs: 60_000,
        filter: (path, isDir) => !(isDir && basename(path).startsWith("skip")) && !path.endsWith(".secret"),
      });
      const w = watchers[watchers.length - 1];

      mkdirSync(join(dir, "skip1"));
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "hide.secret"), "1");
      rmSync(join(dir, "old.txt"));
      mkdirSync(join(dir, "keep"));
      writeFileSync(join(dir, "skip.txt"), "1");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)} ${e.isDir}`)).sort()).toEqual([
        "create a.txt false",
        "create keep true",
        "create skip.txt false",
        "delete old.txt false",
      ]);
    });

    it("reports a throwing filter to onError and keeps the event it threw on, losing no change", async () => {
      const dir = freshDir();
      const errors: string[] = [];
      const batches = await startCollect({
        ...opts({ paths: dir }),
        debounceMs: 60_000,
        maxDebounceMs: 60_000,
        onError: (e) => void errors.push(e.message),
        filter: (path) => {
          if (path.endsWith("boom.txt")) {
            throw new Error("filter boom");
          }
          return !path.endsWith(".secret");
        },
      });

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "boom.txt"), "1");
      writeFileSync(join(dir, "hide.secret"), "1");
      await watchers[watchers.length - 1].flush();

      const events = batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)}`)).sort();
      expect([errors, events]).toEqual([["filter boom"], ["create a.txt", "create boom.txt"]]);
    });

    it("watches only the files and folders depth levels of folders below a root (directories: true)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      const batches = await startCollect(opts({ paths: dir, depth: 0, directories: true }));

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "sub", "b.txt"), "1");
      mkdirSync(join(dir, "sub", "deep"));
      mkdirSync(join(dir, "new"));
      writeFileSync(join(dir, "new", "c.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create a.txt", "create new"]);
    });

    it("reports only the files within depth of a folder moved into a root", async () => {
      const dir = freshDir();
      const src = join(freshDir(), "src");
      mkdirSync(join(src, "deep"), { recursive: true });
      writeFileSync(join(src, "x.txt"), "1");
      writeFileSync(join(src, "deep", "y.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, depth: 1 }));

      renameSync(src, join(dir, "moved"));
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create moved/x.txt"]);
    });

    it("counts depth from each root, a nested one included", async () => {
      const dir = freshDir();
      const inner = join(dir, "a");
      mkdirSync(join(inner, "c"), { recursive: true });
      mkdirSync(join(dir, "b"));
      const batches = await startCollect(opts({ paths: [dir, inner], depth: 0 }));

      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(inner, "c", "g.txt"), "1");
      writeFileSync(join(dir, "b", "x.txt"), "1");
      writeFileSync(join(dir, "top.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create a/f.txt", "create top.txt"]);
    });

    it("keeps depth for a root holding the temp folder", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "tmp"));
      mkdirSync(join(dir, "x", "y"), { recursive: true });
      const before = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, "tmp"); // where fsevents makes its barrier folder: inside the root
      let batches: WatchBatch[];
      try {
        batches = await startCollect(opts({ paths: dir, depth: 1 }));
      } finally {
        if (before === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = before;
        }
      }

      writeFileSync(join(dir, "x", "a.txt"), "1");
      writeFileSync(join(dir, "x", "y", "b.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create x/a.txt"]);
    });

    it("reports a files member deeper than depth below a root", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "a", "b"), { recursive: true });
      const member = join(dir, "a", "b", "f.txt");
      writeFileSync(member, "1");
      const batches = await startCollect(opts({ paths: dir, files: [member], depth: 0 }));

      writeFileSync(member, "22");
      writeFileSync(join(dir, "a", "g.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update a/b/f.txt"]);
    });
  });

  describe(`Watcher [${label}] — gitignore`, () => {
    const relEvents = (batches: WatchBatch[], dir: string) =>
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort();
    /** Write each `relative path: content`, folders made as needed (a trailing `/` makes a folder). */
    const files = (dir: string, entries: Record<string, string>) => {
      for (const [rel, text] of Object.entries(entries)) {
        if (rel.endsWith("/")) {
          mkdirSync(join(dir, rel), { recursive: true });
        } else {
          mkdirSync(join(dir, rel, ".."), { recursive: true });
          writeFileSync(join(dir, rel), text);
        }
      }
    };
    const written = async (dir: string, entries: Record<string, string>) => {
      files(dir, entries);
      await watchers[watchers.length - 1].flush();
    };

    it("reads each folder's .gitignore relative to its folder by default", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "dist/\n", "sub/.gitignore": "*.log\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: undefined }));

      await written(dir, { "dist/a.js": "x", "sub/x.log": "x", "top.log": "x", "sub/kept.txt": "k" });

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt", "create top.log"]);
    });

    it("applies a .gitignore made after start to the files already in its folder", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "sub/a.txt": "a", "sub/x.log": "x" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      await written(dir, { "sub/a.txt": "a2" }); // its folder's rules read before the .gitignore exists
      batches.length = 0;

      await written(dir, { "sub/.gitignore": "*.log\n" });
      const made = relEvents(batches.splice(0), dir);
      await written(dir, { "sub/x.log": "x2" });

      expect([made, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "sub", "x.log"))]).toEqual([
        ["create sub/.gitignore", "delete sub/x.log"],
        [],
        true,
      ]);
    });

    it("reports what a changed .gitignore stops ignoring as created, and watches it", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "dist/\n*.log\n",
        "dist/a.js": "a",
        "dist/deep/b.js": "b",
        "sub/k.log": "k",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": "*.log\n", "sub/.gitignore": "!k.log\n" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "dist/deep/c.js": "c", "sub/k.log": "k2" });

      expect([kept, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "dist", "a.js"))]).toEqual([
        ["create dist/a.js", "create dist/deep/b.js", "create sub/.gitignore", "create sub/k.log", "update .gitignore"],
        ["create dist/deep/c.js", "update sub/k.log"],
        false,
      ]);
    });

    it("judges a folder a changed .gitignore lets in by that folder's own .gitignore as it is now", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "dist/\n",
        "dist/.gitignore": "a.txt\n",
        "dist/a.txt": "a",
        "dist/b.txt": "b",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      watchers[0].isIgnored(join(dir, "dist", "b.txt")); // reads dist/.gitignore while dist is ignored
      files(dir, { "dist/.gitignore": "b.txt\n" }); // unwatched: dist is ignored

      await written(dir, { ".gitignore": "" });

      expect(relEvents(batches, dir)).toEqual(["create dist/.gitignore", "create dist/a.txt", "update .gitignore"]);
    });

    it("watches a file root named .gitignore as that one file, its changes included", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.log\n", "a.txt": "a", "sub/b.txt": "b" });
      const batches = await startCollect(opts({ paths: join(dir, ".gitignore"), gitignore: true }));

      await written(dir, { ".gitignore": "*.tmp\n*.bak\n" }); // another length: a rewrite can share its mtime
      await written(dir, { "a.txt": "a2", "sub/b.txt": "b2" });

      expect(relEvents(batches, dir)).toEqual(["update .gitignore"]);
    });

    it("reports what a changed .gitignore starts ignoring as deleted, then nothing under it", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "dist/a.js": "a", "dist/deep/b.js": "b" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": "dist/\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "dist/c.js": "c", "dist/deep/b.js": "b2" });

      expect([hidden, relEvents(batches, dir)]).toEqual([
        ["create .gitignore", "delete dist/a.js", "delete dist/deep/b.js"],
        [],
      ]);
    });

    it("applies the .gitignore files above a root inside a work tree, and watches a root they ignore", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.tmp\n/pkg/gen/\nout/\n", "pkg/": "", "out/": "" });
      const batches = await startCollect(opts({ paths: [join(dir, "pkg"), join(dir, "out")], gitignore: true }));

      await written(dir, { "pkg/a.tmp": "x", "pkg/gen/b.js": "x", "pkg/c.txt": "c", "out/d.txt": "d" });

      expect(relEvents(batches, dir)).toEqual(["create out/d.txt", "create pkg/c.txt"]);
    });

    it("reads .git/info/exclude below every .gitignore, and ignoreRules above them", async () => {
      const dir = freshDir();
      files(dir, { ".git/info/exclude": "secret*\n!keep.log\n", ".gitignore": "*.log\n!secret.md\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true, ignoreRules: ["!keep.log"] }));

      await written(dir, { "secret.txt": "x", "secret.md": "x", "a.log": "x", "keep.log": "k" });

      expect(relEvents(batches, dir)).toEqual(["create keep.log", "create secret.md"]);
    });

    it("leaves node_modules to git's rules inside a work tree, and ignores it outside one or with gitignore off", async () => {
      const repo = freshDir();
      const plain = freshDir(); // outside every work tree
      files(repo, { ".git/": "", ".gitignore": "*.log\n" });
      const batches = await startCollect(opts({ paths: [repo, plain], gitignore: true }));
      const { w, batches: off } = collect(opts({ paths: repo }));
      await w.start().flush();

      files(plain, { "node_modules/b.js": "x" });
      files(repo, { "node_modules/a.js": "x", "c.log": "x" });
      await Promise.all([watchers[watchers.length - 2].flush(), w.flush()]);

      expect([relEvents(batches, repo), relEvents(off, repo)]).toEqual([
        ["create node_modules/a.js"],
        ["create c.log"],
      ]);
    });

    it("reads the repositories a root outside every work tree holds, and no .gitignore outside them", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { ".gitignore": "y.txt\n", "repo/.git/": "", "repo/.gitignore": "x.txt\n" });
      const batches = await startCollect(opts({ paths: plain, gitignore: true }));

      await written(plain, { "repo/x.txt": "x", "repo/sub/x.txt": "x", "x.txt": "x", "y.txt": "y" });

      expect(relEvents(batches, plain)).toEqual(["create x.txt", "create y.txt"]);
    });

    it("starts a work tree where a .git is made: git's rules judge the folder from then on", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { ".gitignore": "*.log\n", "w.log": "1", "node_modules/m.js": "1" });
      const batches = await startCollect(opts({ paths: plain, gitignore: true }));

      await written(plain, { ".git/HEAD": "ref: refs/heads/main\n" });
      const started = relEvents(batches.splice(0), plain);
      await written(plain, { "w.log": "22", ".git/index": "i" });

      const w = watchers[0];
      expect([
        started,
        relEvents(batches, plain),
        w.isIgnored(join(plain, "w.log")),
        w.isIgnored(join(plain, "node_modules", "m.js")),
      ]).toEqual([["create node_modules/m.js", "delete w.log", "update .gitignore"], [], true, false]);
    });

    it("starts a nested work tree where .git is made in a folder of one, the outer rules ending there", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.tmp\n",
        "sub/.gitignore": "*.log\n",
        "sub/x.tmp": "x",
        "bare/q.txt": "q",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      await written(dir, { "sub/a.txt": "a" }); // sub's rules read while it is no work tree
      batches.length = 0;

      await written(dir, { "sub/.git/HEAD": "h", "bare/.git/HEAD": "h" }); // bare: no rules of its own, no .git known
      const started = relEvents(batches.splice(0), dir);
      await written(dir, { "sub/x.tmp": "x2", "sub/y.log": "y" });

      expect([started, relEvents(batches, dir)]).toEqual([
        ["create sub/x.tmp", "update bare/q.txt", "update sub/.gitignore", "update sub/a.txt"],
        ["update sub/x.tmp"],
      ]);
    });

    it("reports each move's own files once: a repository made in a new folder, then a .git made in one folder, then in another", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { "r.txt": "r", "p/a.txt": "a", "q/b.txt": "b" }); // r.txt: in no work tree, no move reaches it
      const batches = await startCollect(opts({ paths: plain, gitignore: true }));

      await written(plain, { "n/.git/HEAD": "h", "n/c.txt": "c" }); // first seen holding .git: its files' creates
      const found = relEvents(batches.splice(0), plain);
      await written(plain, { "p/.git/HEAD": "h" });
      const first = relEvents(batches.splice(0), plain);
      await written(plain, { "q/.git/HEAD": "h" });

      expect({ found, first, second: relEvents(batches, plain) }).toEqual({
        found: ["create n/c.txt"],
        first: ["update p/a.txt"],
        second: ["update q/b.txt"],
      });
    });

    it("reports nothing for a nested repository's files when setPaths() adds its root", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "a/x.txt": "x", "b/inner/.git/HEAD": "h", "b/inner/y.txt": "y" });
      const batches = await startCollect(opts({ paths: join(dir, "a"), gitignore: true }));

      watchers[0].setPaths([join(dir, "a"), join(dir, "b")]);
      await watchers[0].flush();
      await written(dir, { "a/x.txt": "x2" }); // a scan of the same targets after the baseline

      expect(relEvents(batches, dir)).toEqual(["update a/x.txt"]);
    });

    it("reports nothing for a folder's files when its root is re-added after its .git went or was made, and judges them by the rules now", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.log\n",
        "a/x.txt": "x",
        "b/gone/.git/HEAD": "h",
        "b/gone/y.txt": "y",
        "b/made/y.txt": "y",
        "b/made/q.log": "q", // ignored by the outer rules, not by the new repository's
      });
      const batches = await startCollect(opts({ paths: [join(dir, "a"), join(dir, "b")], gitignore: true }));

      watchers[0].setPaths(join(dir, "a"));
      await watchers[0].flush();
      rmSync(join(dir, "b", "gone", ".git"), { recursive: true });
      files(dir, { "b/made/.git/HEAD": "h", "b/made/.git/info/exclude": "y.txt\n" }); // listed after y.txt
      watchers[0].setPaths([join(dir, "a"), join(dir, "b")]);
      await watchers[0].flush();
      // Changed while b was unwatched: a re-added root reports none of its files, as for a write there.
      const readded = relEvents(batches.splice(0), dir);
      // gone's: the outer rules judge them; made's: its own (q.log watched once its .git is read)
      const logs = { "b/gone/z.log": "z", "b/made/q.log": "q2", "b/made/y.txt": "y2", "b/made/z.log": "z" };
      await written(dir, { "a/x.txt": "x2", "b/gone/w.txt": "w", "b/made/w.txt": "w", ...logs });

      expect({ readded, after: relEvents(batches, dir) }).toEqual({
        readded: [],
        after: [
          "create b/gone/w.txt",
          "create b/made/w.txt",
          "create b/made/z.log",
          "update a/x.txt",
          "update b/made/q.log",
        ],
      });
    });

    it("reports a kept root's files updated when setPaths() adds its parent folder whose .git went or was made meanwhile", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        "gone/.git/HEAD": "h",
        "gone/src/x.txt": "x",
        "gone/other.txt": "o",
        "made/src/x.txt": "x",
        "made/other.txt": "o",
        "made/inner/.git/HEAD": "h", // a kept root that is its own work tree: no move reaches it
        "made/inner/y.txt": "y",
      });
      const kept = [join(dir, "gone", "src"), join(dir, "made", "src"), join(dir, "made", "inner")];
      const batches = await startCollect(opts({ paths: kept, gitignore: true }));

      rmSync(join(dir, "gone", ".git"), { recursive: true });
      files(dir, { "made/.git/HEAD": "h" });
      watchers[0].setPaths([join(dir, "gone"), join(dir, "made")]); // before the roots' check reads either
      await watchers[0].flush();

      // other.txt: new to the baseline the added parents take.
      expect(relEvents(batches, dir)).toEqual(["update gone/src/x.txt", "update made/src/x.txt"]);
    });

    it("reports nothing for a nested repository's files when setPaths() adds its root while the watcher starts", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "a/x.txt": "x", "b/inner/.git/HEAD": "h", "b/inner/y.txt": "y" });
      const { w, batches } = collect(opts({ paths: join(dir, "a"), gitignore: true }));
      w.start();
      w.setPaths([join(dir, "a"), join(dir, "b")]); // while its start walks a
      await w.flush();
      await written(dir, { "b/inner/w.txt": "w" });

      expect(relEvents(batches, dir)).toEqual(["create b/inner/w.txt"]);
    });

    it("judges each followed path to a folder by the rules there, a nested repository's by its own", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.log\n",
        "w/keep.txt": "k",
        "t/sub/.git/HEAD": "h",
        "t/sub/a.txt": "a",
        "t/other/a.txt": "a",
      });
      symlinkSync(join(dir, "t"), join(dir, "w", "l1"));
      symlinkSync(join(dir, "t"), join(dir, "w", "l2")); // its walk replays l1's listing of t
      const batches = await startCollect(opts({ paths: join(dir, "w"), gitignore: true, followSymlinks: true }));

      await written(dir, { "t/sub/new.txt": "n", "t/sub/n.log": "n", "t/other/b.log": "b", "t/other/c.txt": "c" });

      expect(relEvents(batches, dir)).toEqual([
        "create w/l1/other/c.txt",
        "create w/l1/sub/n.log", // the outer *.log does not reach the nested repository
        "create w/l1/sub/new.txt",
        "create w/l2/other/c.txt",
        "create w/l2/sub/n.log",
        "create w/l2/sub/new.txt",
      ]);
    });

    it("reports the files of a folder as moved when its new .git was first found by a lookup: isIgnored, or a write judged there", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "asked/q.txt": "q", "asked/r.txt": "r", "edited/q.txt": "q", "edited/r.txt": "r" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      files(dir, { "edited/q.txt": "q2", "edited/.git/HEAD": "h", "asked/.git/HEAD": "h" });
      watchers[0].isIgnored(join(dir, "asked", "q.txt")); // before the backend sees the .git
      await watchers[0].flush();

      expect(netIn(dir, batches)).toEqual([
        "update asked/q.txt",
        "update asked/r.txt",
        "update edited/q.txt",
        "update edited/r.txt",
      ]);
    });

    it("reports nothing at start for a repository whose .git went after a lookup before start()", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "inner/.git/HEAD": "h", "inner/a.txt": "a" });
      const { w, batches } = collect(opts({ paths: dir, gitignore: true }));
      w.isIgnored(join(dir, "inner", "a.txt")); // the cache learns inner's top before any baseline
      rmSync(join(dir, "inner", ".git"), { recursive: true });
      await w.start().flush();
      await written(dir, { "inner/b.txt": "b" });

      expect(relEvents(batches, dir)).toEqual(["create inner/b.txt"]);
    });

    it("reports nothing for a repository made inside an ignored folder", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "vendor/\n", "vendor/pkg/a.js": "a" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "vendor/pkg/.git/HEAD": "h", "vendor/pkg/b.js": "b" });

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("reports only the listed files of a folder outside its trees when a .git is made there", async () => {
      const dir = freshDir();
      files(dir, { "tree/t.txt": "t", "m/a.txt": "a", "m/b.txt": "b" });
      const batches = await startCollect(
        opts({ paths: join(dir, "tree"), files: [join(dir, "m", "a.txt")], gitignore: true }),
      );

      await written(dir, { "m/.git/HEAD": "h", "m/b.txt": "b2", "m/c.txt": "c" });
      await written(dir, { "m/a.txt": "a2" });

      expect(relEvents(batches, dir)).toEqual(["update m/a.txt"]);
    });

    it("ends and starts again a nested work tree as its .git is removed and made: the outer rules judge it between, and each file it keeps watching is reported moved once, not its folders or a deeper repository's", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.tmp\n",
        "inner/.git/HEAD": "h",
        "inner/.gitignore": "*.log\n",
        "inner/a.ts": "a",
        "inner/sub/b.ts": "b",
        "inner/x.tmp": "x",
        "inner/x.log": "x",
        "inner/deep/.git/HEAD": "h",
        "inner/deep/c.ts": "c",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true, directories: true }));

      rmSync(join(dir, "inner", ".git"), { recursive: true });
      await written(dir, { "inner/a.ts": "a2" }); // written in the same batch: one update
      const ended = relEvents(batches.splice(0), dir);
      await written(dir, { "inner/x.tmp": "x2" });
      const between = relEvents(batches.splice(0), dir);
      const ignored = watchers[0].isIgnored(join(dir, "inner", "x.tmp"));
      await written(dir, { "inner/.git/HEAD": "h" });

      const moved = ["update inner/.gitignore", "update inner/a.ts", "update inner/sub/b.ts"];
      expect([ended, between, ignored, relEvents(batches, dir)]).toEqual([
        ["delete inner/x.tmp", ...moved],
        [],
        true,
        ["create inner/x.tmp", ...moved],
      ]);
    });

    it("ends a work tree where a root's .git is removed: its .gitignore is no git file, node_modules ignored", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { ".git/HEAD": "h", ".gitignore": "*.log\n", "w.log": "1", "node_modules/m.js": "1" });
      const batches = await startCollect(opts({ paths: plain, gitignore: true }));

      rmSync(join(plain, ".git"), { recursive: true });
      await watchers[0].flush();
      const ended = relEvents(batches.splice(0), plain);
      await written(plain, { "node_modules/m.js": "22", "w.log": "22" }); // another length: one NTFS tick's mtime

      expect([ended, relEvents(batches, plain)]).toEqual([
        ["create w.log", "delete node_modules/m.js", "update .gitignore"],
        ["update w.log"],
      ]);
    });

    it("reads a .gitignore with CRLF line ends and a byte order mark as git does", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "﻿a.txt\r\nb.txt\r\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a.txt": "x", "b.txt": "x", "c.txt": "c" });

      expect(relEvents(batches, dir)).toEqual(["create c.txt"]);
    });

    it("stops a work tree's rules at a nested repository, which reads its own", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.txt\n", "inner/.git/": "", "inner/.gitignore": "*.md\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "b.txt": "x", "inner/a.txt": "a", "inner/c.md": "x", "d.md": "d" });

      expect(relEvents(batches, dir)).toEqual(["create d.md", "create inner/a.txt"]);
    });

    it("reads info/exclude from a worktree's common git directory", async () => {
      const dir = freshDir();
      const tree = join(dir, "tree");
      files(dir, { "common/info/exclude": "w.txt\n", "common/worktrees/t/commondir": "../..\n", "tree/": "" });
      writeFileSync(join(tree, ".git"), `gitdir: ${join(dir, "common", "worktrees", "t")}\n`);
      const batches = await startCollect(opts({ paths: tree, gitignore: true }));

      await written(tree, { "w.txt": "x", "v.txt": "v" });

      expect(relEvents(batches, tree)).toEqual(["create v.txt"]);
    });

    it("reports nothing in a folder a .gitignore names, made after start", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "gen/\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "gen/a.js": "x", "gen/deep/b.js": "x", "kept.txt": "k" });

      expect(relEvents(batches, dir)).toEqual(["create kept.txt"]);
    });

    it("reports only the delete of a file swapped for a folder a folder-only rule ignores (directories: true)", async () => {
      const dir = freshDir();
      const names = ["a.d", "b.d", "c.d", "e.d"];
      files(dir, Object.fromEntries(names.map((name) => [name, "1"])));
      const batches = await startCollect(opts({ paths: dir, directories: true, ignoreRules: ["*.d/"] }));
      const w = watchers[watchers.length - 1];

      for (const name of names) {
        rmSync(join(dir, name));
        mkdirSync(join(dir, name));
        await w.flush(); // a batch each: the first path a batch finds gone is the one read again
      }

      expect(seenIn(dir, batches)).toEqual(names.map((name) => `delete ${name}`));
    });

    it("ignores a folder, not a file, by a .gitignore's folder-only line", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "out/\n", "a/out/": "", "b/": "" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a/out/x.txt": "x", "b/out": "f" });

      expect(relEvents(batches, dir)).toEqual(["create b/out"]);
    });

    it("applies the global core.excludesFile below info/exclude, a leading ~/ as HOME", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n*.log\n",
        "repo/.git/info/exclude": "!keep.log\n",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "repo/a.tmp": "x", "repo/keep.log": "k", "repo/c.txt": "c" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create c.txt", "create keep.log"]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("finds git's config by the env option alone, none of process.env's variables taken", async () => {
      const dir = freshDir();
      files(dir, {
        "home/.gitconfig": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "svc/cfg": `[core]\n\texcludesFile = ${toPosix(join(dir, "svc", "ign"))}\n`,
        "svc/ign": "*.log\n",
        "repo/.git/": "",
      });
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = join(dir, "svc", "cfg");
      try {
        const env = { HOME: join(dir, "home") };
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

        await written(dir, { "repo/a.tmp": "x", "repo/b.log": "x", "repo/c.txt": "x" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create b.log", "create c.txt"]);
      } finally {
        process.env.GIT_CONFIG_GLOBAL = saved;
      }
    });

    it.skipIf(WINDOWS)(
      "reads the system config of the git on PATH (its prefix's etc, Homebrew's for its Cellar), GIT_CONFIG_SYSTEM in its place, none under GIT_CONFIG_NOSYSTEM",
      () => {
        const dir = freshDir();
        const excludes = (name: string) => `[core]\n\texcludesFile = ${toPosix(join(dir, name))}\n`;
        files(dir, {
          "pre/etc/gitconfig": excludes("log.ign"),
          "brew/etc/gitconfig": excludes("tmp.ign"),
          "X.app/Contents/Developer/usr/share/git-core/gitconfig": excludes("tmp.ign"),
          "X.app/Contents/Developer/usr/etc/gitconfig": excludes("bak.ign"), // Apple's git is built for /usr: /etc
          "etc/gitconfig": excludes("log.ign"), // no prefix for wrap/git, outside a bin folder
          "log.ign": "*.log\n",
          "tmp.ign": "*.tmp\n",
          "other.cfg": excludes("bak.ign"),
          "empty.cfg": "",
          "bak.ign": "*.bak\n",
          "repo/.git/": "",
        });
        for (const git of [
          "pre/bin/git",
          "brew/Cellar/git/9.9/bin/git",
          "X.app/Contents/Developer/usr/bin/git",
          "wrap/git",
        ]) {
          mkdirSync(join(dir, git, ".."), { recursive: true });
          writeFileSync(join(dir, git), "");
          chmodSync(join(dir, git), 0o755);
        }
        mkdirSync(join(dir, "brew", "bin"));
        symlinkSync(join(dir, "brew", "Cellar", "git", "9.9", "bin", "git"), join(dir, "brew", "bin", "git"));
        const ignored = (env: Record<string, string>) => {
          const options = opts({ paths: join(dir, "repo"), gitignore: true, env: { GIT_CONFIG_GLOBAL: "", ...env } });
          const w = new Watcher({ ...options, onChange: () => {} });
          watchers.push(w);
          return ["a.bak", "a.log", "a.tmp"].filter((name) => w.isIgnored(join(dir, "repo", name)));
        };
        const pre = join(dir, "pre", "bin");
        const xcode = join(dir, "X.app", "Contents", "Developer", "usr", "bin");

        expect({
          prefix: ignored({ PATH: `${join(dir, "none")}:${pre}` }),
          cellar: ignored({ PATH: join(dir, "brew", "bin") }),
          replaced: ignored({ PATH: pre, GIT_CONFIG_SYSTEM: join(dir, "other.cfg") }),
          off: ignored({ PATH: pre, GIT_CONFIG_NOSYSTEM: "1" }),
          noGit: ignored({ PATH: join(dir, "none") }),
          relative: ignored({ PATH: relative(process.cwd(), pre) }), // a service's folder is no shell's
          wrapper: ignored({ PATH: join(dir, "wrap") }),
          // Apple's file, then /etc/gitconfig (Apple builds its git for /usr): a cell only on a host with none.
          ...(existsSync("/etc/gitconfig") ? {} : { developer: ignored({ PATH: xcode }) }),
          developerEmpty: ignored({ PATH: xcode, GIT_CONFIG_SYSTEM: join(dir, "empty.cfg") }), // Apple's still read
          developerReplaced: ignored({ PATH: xcode, GIT_CONFIG_SYSTEM: join(dir, "other.cfg") }), // read after Apple's
        }).toEqual({
          prefix: ["a.log"],
          cellar: ["a.tmp"],
          replaced: ["a.bak"],
          off: [],
          noGit: [],
          relative: [],
          wrapper: [],
          ...(existsSync("/etc/gitconfig") ? {} : { developer: process.platform === "darwin" ? ["a.tmp"] : ["a.bak"] }),
          developerEmpty: process.platform === "darwin" ? ["a.tmp"] : [],
          developerReplaced: ["a.bak"],
        });
      },
    );

    it("reads the XDG default ignore file, which a repository's relative core.excludesFile replaces", async () => {
      const dir = freshDir();
      const plain = freshDir(); // outside every work tree
      files(dir, {
        "xdg/git/ignore": "*.tmp\n",
        "a/.git/": "",
        "b/.git/config": "[core]\n\texcludesFile = rel.ign\n",
        "b/rel.ign": "*.md\n",
        "b/sub/rel.ign": "*.txt\n",
      });
      const saved = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = join(dir, "xdg");
      try {
        const batches = await startCollect(opts({ paths: [join(dir, "a"), join(dir, "b"), plain], gitignore: true }));

        files(plain, { "p.tmp": "x" });
        await written(dir, { "a/1.tmp": "x", "a/2.md": "x", "b/3.tmp": "x", "b/4.md": "x", "b/sub/5.txt": "x" });

        const [plainPath, dirPath] = [toPosix(plain), toPosix(dir)];
        const events = batches.flatMap((b) =>
          b.events.map(
            (e) =>
              `${e.type} ${e.path.startsWith(plainPath) ? `plain${e.path.slice(plainPath.length)}` : e.path.slice(dirPath.length + 1)}`,
          ),
        );
        expect(events.sort()).toEqual(["create a/2.md", "create b/3.tmp", "create b/sub/5.txt", "create plain/p.tmp"]);
      } finally {
        if (saved === undefined) {
          delete process.env.XDG_CONFIG_HOME; // assigning undefined would store "undefined"
        } else {
          process.env.XDG_CONFIG_HOME = saved;
        }
      }
    });

    it("matches a repository's git rules and ignoreRules ignoring case under its core.ignoreCase", async () => {
      const dir = freshDir();
      files(dir, {
        "ci/.git/config": "[core]\n\tbare = false\n\tignorecase\n",
        "ci/.gitignore": "*.LOG\nreadme.MD\n",
        "cs/.git/": "",
        "cs/.gitignore": "*.LOG\n",
      });
      const batches = await startCollect(
        opts({ paths: [join(dir, "ci"), join(dir, "cs")], gitignore: true, ignoreRules: ["*.TMP"] }),
      );

      await written(dir, { "ci/a.log": "x", "ci/README.md": "x", "ci/b.tmp": "x", "ci/c.txt": "c", "cs/d.log": "d" });

      expect(relEvents(batches, dir)).toEqual(["create ci/c.txt", "create cs/d.log"]);
    });

    it("judges by core.ignoreCase again once a running watcher's repository sets it", async () => {
      const dir = freshDir();
      files(dir, { ".git/config": "[core]\n\tbare = false\n", ".gitignore": "*.LOG\n", "a.log": "a" });
      const { w, batches } = collect(opts({ paths: dir, gitignore: true }));
      await w.start().flush();
      expect(w.isIgnored(join(dir, "a.log"))).toBe(false);

      await written(dir, { ".git/config": "[core]\n\tbare = false\n\tignorecase = true\n" });
      await written(dir, { "b.log": "b", "c.txt": "c" });

      expect(w.isIgnored(join(dir, "a.log"))).toBe(true);
      expect(relEvents(batches, dir)).toEqual(["create c.txt", "delete a.log"]);
    });

    it.each([
      ["the outer root ignores", { ignore: ["ign"] }, {}],
      ["the outer repository ignores", {}, { ".git/": "", ".gitignore": "ign/\n" }],
    ])("judges a nested root again when its top's .gitignore, in a folder %s, changes", async (_, rule, outer) => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      files(dir, { ...outer, "ign/repo/.git/": "", "ign/repo/.gitignore": "*.log\n", "ign/repo/src/x.log": "x" });
      const paths = [dir, join(dir, "ign/repo/src")];
      const { w, batches } = collect(opts({ paths, ...rule, gitignore: true, env }));
      await w.start().flush();
      expect(w.isIgnored(join(dir, "ign/repo/src/x.log"))).toBe(true);

      await written(dir, { "ign/repo/.gitignore": "*.tmp\n*.bak\n" });

      expect(w.isIgnored(join(dir, "ign/repo/src/x.log"))).toBe(false);
      expect(relEvents(batches, dir)).toEqual(["create ign/repo/src/x.log"]);
    });

    it("judges by a core.excludesFile that is the repository's own .gitignore once it changes", async () => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      files(dir, {
        "repo/.git/config": "[core]\n\tbare = false\n\texcludesFile = .gitignore\n",
        "repo/.gitignore": "*.log\n",
        "repo/a.log": "a",
      });
      const repo = join(dir, "repo");
      const { w, batches } = collect(opts({ paths: repo, gitignore: true, env }));
      await w.start().flush();
      expect(w.isIgnored(join(repo, "a.log"))).toBe(true);

      await written(repo, { ".gitignore": "*.tmp\n*.bak\n" });

      expect(w.isIgnored(join(repo, "a.log"))).toBe(false);
      expect(relEvents(batches, repo)).toEqual(["create a.log", "update .gitignore"]);
    });

    it("checks a top's .gitignore again once setPaths() leaves the top uncovered", async () => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      files(dir, { "a/repo/.git/": "", "a/repo/.gitignore": "*.log\n", "a/repo/x.log": "x", "b/": "" });
      const { w, batches } = collect(opts({ paths: join(dir, "a"), gitignore: true, env }));
      await w.start().flush();
      expect(w.isIgnored(join(dir, "a/repo/x.log"))).toBe(true);

      w.setPaths([join(dir, "b")]);
      await written(dir, { "a/repo/.gitignore": "*.tmp\n*.bak\n" });
      w.setPaths([join(dir, "a")]);
      await w.flush();
      expect(w.isIgnored(join(dir, "a/repo/x.log"))).toBe(false);
      const before = batches.length;
      await written(dir, { "a/repo/x.log": "x2" });

      expect(relEvents(batches.slice(before), dir)).toEqual(["update a/repo/x.log"]);
    });

    it("judges by git's own excludes no more once a running watcher's global config sets core.excludesFile empty", async () => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      files(dir, { "home/": "", "xdg/git/ignore": "*.log\n", "repo/.git/": "", "repo/a.log": "a" });
      const repo = join(dir, "repo");
      const { w, batches } = collect(opts({ paths: repo, gitignore: true, env }));
      await w.start().flush();
      expect(w.isIgnored(join(repo, "a.log"))).toBe(true);

      await written(dir, { "home/.gitconfig": "[core]\n\texcludesFile =\n" });

      expect(w.isIgnored(join(repo, "a.log"))).toBe(false);
      expect(relEvents(batches, repo)).toEqual(["create a.log"]);
    });

    it.each([
      ["the .gitignore of a folder above the root", ".gitignore", "*.log\n", "*.tmp\n"],
      ["the config", ".git/config", "[core]\n\texcludesFile = log.ign\n", "[core]\n\texcludesFile = tmp.ign\n"],
      ["the global excludes file", "../xdg/git/ignore", "*.log\n", "*.tmp\n"],
    ])("reads %s again, written at the same size as soon as it was read", async (_, name, log, tmp) => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      const top = join(dir, "w");
      files(top, { ".git/": "", "log.ign": "*.log\n", "tmp.ign": "*.tmp\n", "sub/a.log": "a", [name]: log });
      const w = collect(opts({ paths: join(top, "sub"), gitignore: true, env })).w;
      await w.start().flush();
      const ignored: boolean[] = [];
      for (let i = 0; i < IN_ONE_TICK; i++) {
        for (const rules of [tmp, log]) {
          await written(top, { [name]: rules });
          ignored.push(w.isIgnored(join(top, "sub/a.log")));
        }
      }
      expect(ignored).toEqual(ignored.map((_state, i) => i % 2 === 1));
    });

    it("judges every repository reading one global excludes file again once it changes", async () => {
      const dir = freshDir();
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      files(dir, {
        "xdg/git/ignore": "*.log\n",
        "w/r1/.git/": "",
        "w/r1/a.log": "a",
        "w/r2/.git/": "",
        "w/r2/a.log": "a",
      });
      const root = join(dir, "w");
      const { w, batches } = collect(opts({ paths: root, gitignore: true, env }));
      await w.start().flush();
      expect([w.isIgnored(join(root, "r1/a.log")), w.isIgnored(join(root, "r2/a.log"))]).toEqual([true, true]);

      await written(dir, { "xdg/git/ignore": "*.tmp\n" });

      expect([w.isIgnored(join(root, "r1/a.log")), w.isIgnored(join(root, "r2/a.log"))]).toEqual([false, false]);
      expect(relEvents(batches, root)).toEqual(["create r1/a.log", "create r2/a.log"]);
    });

    it.each([
      [
        "reads config.worktree under extensions.worktreeConfig",
        "[core]\n\trepositoryformatversion = 0\n",
        ["create b.txt"],
      ],
      ["reads no config.worktree with no core.repositoryformatversion, as git", "", ["create a.tmp", "create b.txt"]],
    ])("%s", async (_, version, events) => {
      const dir = freshDir();
      files(dir, {
        ".git/config": `[extensions]\n\tworktreeConfig = true\n${version}`,
        ".git/config.worktree": "[core]\n\texcludesFile = w.ign\n",
        "w.ign": "*.tmp\n",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a.tmp": "x", "b.txt": "b" });

      expect(relEvents(batches, dir)).toEqual(events);
    });

    it("never reads a .gitignore that is a symlink, as git", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "rules.txt": "*.log\n", "sub/": "" });
      symlinkSync("../rules.txt", join(dir, "sub", ".gitignore"));
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/a.log": "x" });

      expect(relEvents(batches, dir)).toEqual(["create sub/a.log"]);
    });

    it("applies a changed .gitignore above a root, and reports nothing when it is rewritten with the same rules", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "", "pkg/a.log": "1", "pkg/b.txt": "b" });
      const batches = await startCollect(opts({ paths: join(dir, "pkg"), gitignore: true }));

      await written(dir, { ".gitignore": "*.log\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "pkg/a.log": "22", ".gitignore": "# the same\n*.log\n" });

      expect([hidden, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "pkg", "a.log"))]).toEqual([
        ["delete pkg/a.log"],
        [],
        true,
      ]);
    });

    it("applies a changed .git/info/exclude: what it starts ignoring deleted, what it stops ignoring created", async () => {
      const dir = freshDir();
      files(dir, { ".git/info/exclude": "", "z.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".git/info/exclude": "*.log\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "z.log": "22" });
      const quiet = relEvents(batches.splice(0), dir);
      await written(dir, { ".git/info/exclude": "" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "z.log": "333" });

      expect([hidden, quiet, kept, relEvents(batches, dir)]).toEqual([
        ["delete z.log"],
        [],
        ["create z.log"],
        ["update z.log"],
      ]);
    });

    it("applies a change to the global core.excludesFile", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "home/ign": "*.bak\n*.old\n" }); // another length: a rewrite can share its mtime
        const kept = relEvents(batches.splice(0), join(dir, "repo"));
        await written(dir, { "repo/g.tmp": "22" });

        expect([kept, relEvents(batches, join(dir, "repo"))]).toEqual([["create g.tmp"], ["update g.tmp"]]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("applies the default excludes file while the one behind :(optional) is missing, not where git's stat of it fails", async () => {
      const dir = freshDir();
      const holder = join(dir, "holder");
      files(dir, {
        "xdg/git/ignore": "*.tmp\n",
        holder: "",
        "repo/.git/config": `[core]\n\texcludesFile = :(optional)${toPosix(holder)}/x\n`,
        "repo/g.tmp": "1",
      });
      const env = { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") };
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));
      const after = async (entries: Record<string, string>) => {
        rmSync(holder, { recursive: true });
        await written(dir, entries);
        return relEvents(batches.splice(0), join(dir, "repo"));
      };

      expect([
        await after({ "holder/": "" }),
        await after({ holder: "" }),
        await after({ "holder/x/": "" }), // a folder in its place: git fails
        await after({ "holder/": "" }),
      ]).toEqual([["delete g.tmp"], ["create g.tmp"], [], ["delete g.tmp"]]);
    });

    it("applies a change to an excludes file reached through a symlink", async () => {
      const dir = freshDir();
      files(dir, {
        "dotfiles/ign": "*.tmp\n",
        "repo/.git/config": "[core]\n\texcludesFile = ign\n",
        "repo/g.tmp": "1",
      });
      symlinkSync(join(dir, "dotfiles", "ign"), join(dir, "repo", "ign"));
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

      await written(dir, { "dotfiles/ign": "*.bak\n*.old\n" }); // another length: a rewrite can share its mtime

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp"]);
    });

    it("reads core.excludesFile again when the global config names another file", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "home/ign2": "*.bak\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
        "repo/g.bak": "1",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "home/cfg": "[core]\n\texcludesFile = ~/ign2\n" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp", "delete g.bak"]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("applies the excludes file an includeIf onbranch: names once HEAD moves to that branch", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": '[includeIf "onbranch:dev"]\n\tpath = ~/inc\n',
        "home/inc": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "repo/.git/HEAD": "ref: refs/heads/main\n",
        "repo/g.tmp": "1",
      });
      const env = { HOME: join(dir, "home"), GIT_CONFIG_GLOBAL: join(dir, "home", "cfg") };
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

      await written(dir, { "repo/.git/HEAD": "ref: refs/heads/dev\n" });

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["delete g.tmp"]);
    });

    it("reads core.excludesFile again when a file the global config includes names another one", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[include]\n\tpath = ~/inc\n",
        "home/inc": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "home/ign2": "*.bak\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
        "repo/g.bak": "1",
      });
      const env = { HOME: join(dir, "home"), GIT_CONFIG_GLOBAL: join(dir, "home", "cfg") };
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

      await written(dir, { "home/inc": "[core]\n\texcludesFile = ~/ign2\n" });

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp", "delete g.bak"]);
    });

    it("reads core.excludesFile again when the repository's config names another file", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/config": "[core]\n\texcludesFile = a.ign\n",
        "a.ign": "e.tmp\n",
        "bb.ign": "e.bak\n",
        "e.tmp": "1",
        "e.bak": "1",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".git/config": "[core]\n\texcludesFile = bb.ign\n" });

      expect(relEvents(batches, dir)).toEqual(["create e.tmp", "delete e.bak"]);
    });

    it("starts a work tree where a .git is made in a root's parent folder", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { "r/.gitignore": "*.log\n", "r/w.log": "1", "r/node_modules/m.js": "1" });
      const batches = await startCollect(opts({ paths: join(plain, "r"), gitignore: true }));

      await written(plain, { ".git/HEAD": "h" });

      expect(relEvents(batches, join(plain, "r"))).toEqual([
        "create node_modules/m.js",
        "delete w.log",
        "update .gitignore",
      ]);
    });

    it.skipIf(WINDOWS)("takes no rules of a repository a link leads the root out of, as git does", async () => {
      const dir = freshDir();
      const out = freshDir(); // in no repository
      files(out, { "in/a.log": "1" });
      files(dir, { ".git/": "", ".gitignore": "*.log\n", "sub/in/": "" });
      symlinkSync(out, join(dir, "out"));
      symlinkSync("sub", join(dir, "within"));
      const roots = ["out", "out/in", "within/in", "sub/in"].map((name) => join(dir, name));
      const ignored = (w: Watcher) => roots.map((root) => w.isIgnored(join(root, "b.log"), false));
      const batches = await startCollect(opts({ paths: roots[0], gitignore: true }));

      await written(out, { "b.log": "1" });
      const seen = relEvents(batches, dir);

      expect([seen, ...roots.map((paths) => ignored(new Watcher({ paths })).filter(Boolean).length)]).toEqual([
        ["create out/b.log"],
        0,
        0,
        1,
        1,
      ]);
    });

    /** Makes `dir` a repository whose rules above pkg/app name paths in it by each kind of line. */
    const linkedRepo = (dir: string) => {
      git(dir, "init", "-q");
      files(dir, {
        ".git/info/exclude": "secret*\n",
        ".gitignore": "*.log\n!keep.log\n/pkg/app/gen/\npkg/*/*.tmp\n/app/no.txt\n",
        "pkg/.gitignore": "app/out/\n/no.txt\n",
        "pkg/app/.gitignore": "/own.txt\n",
        "pkg/app/deep/.gitignore": "d*.js\n",
      });
    };

    it.skipIf(WINDOWS)(
      "applies the rules of the repository a link leads the root into, as git started there does",
      async () => {
        const dir = freshDir();
        const outer = freshDir();
        linkedRepo(dir);
        git(outer, "init", "-q");
        files(outer, { ".gitignore": "*.txt\n*.js\n" }); // none of it reaches a root linked out of it
        const plain = freshDir(); // in no repository
        symlinkSync(join(dir, "pkg", "app"), join(plain, "app"));
        symlinkSync(join(dir, "pkg"), join(plain, "pkg"));
        symlinkSync(join(dir, "pkg", "app"), join(outer, "app"));
        symlinkSync(join("pkg", "app"), join(dir, "within"));
        const names = ["a.log", "keep.log", "gen/g.js", "deep/gen/k.js", "a.tmp", "deep/a.tmp", "out/o.js", "no.txt"];
        names.push("secret", "own.txt", "deep/own.txt", "deep/d.js", "deep/e.js");
        const kept = ["deep/a.tmp", "deep/e.js", "deep/gen/k.js", "deep/own.txt", "keep.log", "no.txt"];
        const roots = [join(plain, "app"), join(plain, "pkg", "app"), join(outer, "app"), join(dir, "within")];
        const made = roots.map((paths) => collect(opts({ paths, gitignore: true, env: GIT_ENV })));
        for (const { w, batches } of made) {
          await w.start().flush();
          batches.length = 0;
        }

        files(join(dir, "pkg", "app"), Object.fromEntries(names.map((name) => [name, "1"])));
        const answers = [];
        for (const [i, { w, batches }] of made.entries()) {
          await w.flush();
          const root = roots[i];
          const said = replayAskGit(root, ["check-ignore", ...names], GIT_ENV)
            .out.toString()
            .split("\n");
          answers.push({
            git: names.filter((name) => !said.includes(name)).sort(),
            events: relEvents(batches, root),
            asked: names.filter((name) => !w.isIgnored(join(root, name), false)).sort(),
          });
        }

        const answer = { git: kept, events: kept.map((name) => `create ${name}`), asked: kept };
        expect(answers).toEqual(roots.map(() => answer));
      },
    );

    it.skipIf(WINDOWS).each([
      { also: "nothing", across: undefined },
      { also: "the repository", across: undefined },
      { also: "another link into it", across: undefined },
      { also: "nothing", across: "1" },
    ])(
      "applies a changed rule above the folder a link leads the root to, and the link's own way elsewhere (watched too: $also, git looking across volumes: $across)",
      async ({ also, across }) => {
        const env = { ...process.env, GIT_DISCOVERY_ACROSS_FILESYSTEM: across };
        const dir = freshDir();
        const plain = freshDir(); // in no repository
        files(dir, { ".git/": "", "pkg/.gitignore": "app/a.txt\n", "pkg/app/a.txt": "1", "pkg/app/b.txt": "1" });
        files(dir, { "lib/app/a.txt": "1", "lib/.gitignore": "app/b.txt\n", "lib/app/b.txt": "1" });
        files(dir, { "gen/app/.gitignore": "*\n", "gen/app/g.txt": "1" }); // it ignores itself: no event tells of it
        const root = join(plain, "app");
        const leadTo = (name: string) => {
          rmSync(root);
          symlinkSync(join(dir, name, "app"), root);
        };
        symlinkSync(join(dir, "pkg", "app"), root);
        const other = join(freshDir(), "other");
        symlinkSync(join(dir, "pkg", "app"), other);
        const others = { nothing: [], "the repository": [dir], "another link into it": [other] }[also]!;
        const batches = await startCollect(opts({ paths: [root, ...others], gitignore: true, env }));
        const step = async (change: () => void) => {
          batches.length = 0;
          change();
          await watchers[0].flush();
          const events = netIn(plain, batches).filter((e) => !e.includes(".."));
          return {
            events,
            ignored: ["a.txt", "b.txt"].filter((name) => watchers[0].isIgnored(join(root, name), false)),
          };
        };

        const steps = [
          await step(() => files(dir, { "pkg/.gitignore": "/app/b.txt\n" })),
          await step(() => files(dir, { ".gitignore": "pkg/app/a.txt\n" })),
          await step(() => renameSync(join(dir, ".git"), join(dir, "was"))),
          await step(() => renameSync(join(dir, "was"), join(dir, ".git"))),
          await step(() => leadTo("lib")),
          await step(() => leadTo("gen")),
          await step(() => files(dir, { "lib/.gitignore": "app/a.txt\n" })), // while the link leads elsewhere
          await step(() => leadTo("lib")),
          await step(() => files(dir, { "lib/app/c.txt": "1" })),
        ];

        expect(steps).toEqual([
          { events: ["create app/a.txt", "delete app/b.txt"], ignored: ["b.txt"] },
          { events: ["delete app/a.txt"], ignored: ["a.txt", "b.txt"] },
          { events: ["create app/a.txt", "create app/b.txt"], ignored: [] },
          { events: ["delete app/a.txt", "delete app/b.txt"], ignored: ["a.txt", "b.txt"] },
          { events: ["create app/a.txt"], ignored: ["b.txt"] },
          { events: ["delete app/a.txt"], ignored: ["a.txt", "b.txt"] },
          { events: [], ignored: ["a.txt", "b.txt"] },
          { events: ["create app/b.txt"], ignored: ["a.txt"] },
          { events: ["create app/c.txt"], ignored: ["a.txt"] },
        ]);
      },
    );

    it.skipIf(WINDOWS)(
      "applies its own rules to a folder made in the place of a link into another repository",
      async () => {
        const dir = freshDir(); // in no repository
        files(dir, { "in/.git/": "", "two/.git/": "", "two/gen/.gitignore": "*\n", "two/gen/a.txt": "1" });
        const root = join(dir, "in", "root");
        symlinkSync(join(dir, "two", "gen"), root);
        await startCollect(opts({ paths: root, gitignore: true }));
        const ignored = () => watchers[0].isIgnored(join(root, "a.txt"), false);
        const states = [ignored()];

        rmSync(root);
        files(dir, { "in/root/a.txt": "1" });
        await watchers[0].flush();
        states.push(ignored());

        expect(states).toEqual([true, false]);
      },
    );

    it.skipIf(WINDOWS).each([
      { then: "led elsewhere", followSymlinks: true },
      { then: "led elsewhere", followSymlinks: false },
      { then: "a folder", followSymlinks: true },
      { then: "a folder", followSymlinks: false },
    ])(
      "applies no rule read through a link once only a root above it is watched, the link then $then (followSymlinks: $followSymlinks)",
      async ({ then, followSymlinks }) => {
        const dir = freshDir(); // in no repository
        files(dir, { "up/.git/": "", "up/f": "1", "in/.git/": "", "in/gen/.gitignore": "*\n", "in/gen/a.txt": "1" });
        files(dir, { "in/src/a.txt": "1" });
        const link = join(dir, "up", "link");
        symlinkSync(join(dir, "in", "gen"), link);
        const batches = await startCollect(opts({ paths: [link, join(dir, "up")], gitignore: true, followSymlinks }));
        const ignored = () => watchers[0].isIgnored(join(link, "a.txt"), false);
        const states = [ignored()];

        watchers[0].setPaths([join(dir, "up")]);
        await watchers[0].flush();
        rmSync(link);
        if (then === "a folder") {
          files(dir, { "up/link/a.txt": "1" });
        } else {
          symlinkSync(join(dir, "in", "src"), link);
        }
        await watchers[0].flush();
        batches.length = 0;
        files(dir, { [then === "a folder" ? "up/link/a.txt" : "in/src/a.txt"]: "2, longer" });
        await watchers[0].flush();
        const events = relEvents(batches, dir);
        states.push(ignored());

        expect({ states, events }).toEqual({
          states: [true, false],
          events: followSymlinks || then === "a folder" ? ["update up/link/a.txt"] : [],
        });
      },
    );

    it.skipIf(WINDOWS)(
      "reports a link not followed led elsewhere and nothing below it, a repository nested there asked about before",
      async () => {
        const dir = freshDir(); // in no repository
        files(dir, { "up/.git/": "", "up/f": "1", "in/.git/": "", "in/src/nest/a.txt": "1" });
        files(dir, { "in/gen/nest/.git/": "", "in/gen/nest/.gitignore": "*\n", "in/gen/nest/a.txt": "1" });
        const link = join(dir, "up", "link");
        symlinkSync(join(dir, "in", "gen"), link);
        const batches = await startCollect(opts({ paths: join(dir, "up"), gitignore: true, followSymlinks: false }));
        const ignored = () => watchers[0].isIgnored(join(link, "nest", "a.txt"), false);
        const states = [ignored()];

        rmSync(link);
        symlinkSync(join(dir, "in", "src"), link);
        await watchers[0].flush();
        const led = relEvents(batches.splice(0), dir);
        files(dir, { "in/src/nest/a.txt": "2, longer" });
        await watchers[0].flush();
        states.push(ignored());

        expect({ states, led, written: relEvents(batches, dir) }).toEqual({
          states: [true, false],
          led: ["update up/link"],
          written: [],
        });
      },
    );

    it.skipIf(WINDOWS)(
      "reads the .gitignore of a folder made in the place of a link while neither was watched",
      async () => {
        const dir = freshDir(); // in no repository
        files(dir, { "up/.git/": "", "other/f": "1", "in/.git/": "", "in/gen/.gitignore": "*\n", "in/gen/a.txt": "1" });
        const link = join(dir, "up", "link");
        symlinkSync(join(dir, "in", "gen"), link);
        const batches = await startCollect(opts({ paths: link, gitignore: true }));
        expect(watchers[0].isIgnored(join(link, "a.txt"), false)).toBe(true);

        watchers[0].setPaths([join(dir, "other")]);
        await watchers[0].flush();
        rmSync(link);
        files(dir, { "up/link/.gitignore": "none\n", "up/link/a.txt": "1" });
        watchers[0].setPaths([join(dir, "up")]);
        await watchers[0].flush();
        batches.length = 0;
        files(dir, { "up/link/a.txt": "2, longer" });
        await watchers[0].flush();

        expect(relEvents(batches, dir)).toEqual(["update up/link/a.txt"]);
      },
    );

    it.skipIf(WINDOWS)("follows a link led elsewhere as the .git where it led goes", async () => {
      const dir = freshDir(); // in no repository
      files(dir, {
        "in/.git/": "",
        "in/gen/.gitignore": "*\n",
        "in/gen/a.txt": "1",
        "in/b.txt": "1",
        "two/.git/": "",
        "two/src/a.txt": "1",
      });
      const link = join(dir, "link");
      symlinkSync(join(dir, "in", "gen"), link);
      const batches = await startCollect(opts({ paths: [link, join(dir, "in")], gitignore: true }));
      const ignored = () => watchers[0].isIgnored(join(link, "a.txt"), false);
      const states = [ignored()];

      renameSync(join(dir, "in", ".git"), join(dir, "in", "was"));
      rmSync(link);
      symlinkSync(join(dir, "two", "src"), link);
      // The .git's event, which moves this file, is judged before the check of the roots
      await waitFor(() => has(batches, join(dir, "in", "b.txt"), "update"));
      await watchers[0].flush();
      states.push(ignored());
      batches.length = 0;
      files(dir, { "two/src/a.txt": "2, longer" });
      await watchers[0].flush();

      expect(states).toEqual([true, false]);
      expect(relEvents(batches, dir)).toEqual(["update link/a.txt"]);
    });

    it.skipIf(WINDOWS).each([
      { also: "no other root", others: [], read: [false, false, true] },
      {
        also: "no other root, but the link is led back",
        others: [],
        to: ["two", "in/one"],
        read: [true, false, false],
      },
      { also: "no other root, by setPaths()", others: [], set: true, read: [false, false, true] },
      { also: "another link into the first", others: ["links/kept"], read: [true, false, true] },
      { also: "a plain root in the first", others: ["in/one/lib"], read: [true, false, true] },
      {
        also: "no other root, but one in a repository nested in the first",
        others: ["in/one/own"],
        read: [false, false, true],
      },
      { also: "a root above the first", others: ["in"], read: [true, false, true] },
    ])(
      "reads the config of a repository no more once the link into it leads elsewhere, but where a root needs it: $also",
      async ({ others, set, to = ["two", "three"], read }) => {
        const dir = freshDir(); // in no repository
        const names = ["in/one", "two", "three"];
        files(dir, Object.fromEntries(names.map((name) => [`${name}/.git/config`, ""])));
        files(dir, Object.fromEntries(names.map((name) => [`${name}/pkg/a.txt`, "1"])));
        files(dir, { "links/": "", "in/one/lib/a.txt": "1", "in/one/own/.git/": "" });
        let root = join(dir, "links", "cur");
        const paths = () => [root, ...others.map((name) => join(dir, name))];
        for (const link of ["cur", "kept"]) {
          symlinkSync(join(dir, "in", "one", "pkg"), join(dir, "links", link));
        }
        await startCollect(opts({ paths: paths(), gitignore: true }));
        for (const name of to) {
          if (set) {
            root = join(dir, "links", name);
          } else {
            rmSync(root);
          }
          symlinkSync(join(dir, name, "pkg"), root);
          if (set) {
            watchers[0].setPaths(paths());
          }
          await watchers[0].flush();
        }

        // Read again once changed: the time of its last access tells
        const configs = names.map((name) => join(dir, name, ".git", "config"));
        const control = join(dir, "control");
        for (const path of [...configs, control]) {
          writeFileSync(path, "# changed\n");
          utimesSync(path, 1, 2); // the read before the write: APFS moves it at a read only then
        }
        const accessed = (path: string) => statSync(path).atimeMs !== 1000;
        await watchers[0].flush();
        const answers = configs.map(accessed);

        readFileSync(control);
        expect(accessed(control)).toBe(true); // else this disk keeps no access times
        expect(answers).toEqual(read);
      },
    );

    it.skipIf(WINDOWS)(
      "applies the changed rules of a repository nested in one a link led to, once it leads elsewhere",
      async () => {
        const dir = freshDir(); // in no repository
        files(dir, {
          "in/.git/": "",
          "in/pkg/f": "1",
          "in/nested/.git/info/exclude": "",
          "in/nested/a.txt": "1",
          "out/f": "1",
        });
        const link = join(dir, "link");
        const nested = join(dir, "in", "nested");
        symlinkSync(join(dir, "in", "pkg"), link);
        const batches = await startCollect(opts({ paths: [link, nested], gitignore: true }));
        rmSync(link);
        symlinkSync(join(dir, "out"), link);
        await watchers[0].flush();
        batches.length = 0;

        files(dir, { "in/nested/.git/info/exclude": "a.txt\n" });
        await watchers[0].flush();

        expect(relEvents(batches, dir)).toEqual(["delete in/nested/a.txt"]);
      },
    );

    it.skipIf(WINDOWS).each([
      { also: "nothing", kept: "out" },
      { also: "a root above", kept: "up" },
      { also: "a root below", kept: "up/link/sub" },
    ])(
      "applies the rules where a link leads once watched again, led elsewhere while it was not (watched all along: $also)",
      async ({ kept }) => {
        const dir = freshDir(); // in no repository
        files(dir, { "in/.git/": "", "in/gen/.gitignore": "*\n", "in/gen/a.txt": "1", "in/gen/sub/f": "1" });
        files(dir, { "in/src/a.txt": "1", "in/src/sub/f": "1", "out/f": "1", "up/f": "1" });
        const link = join(dir, "up", "link");
        const leadTo = (name: string) => symlinkSync(join(dir, "in", name), link);
        leadTo("gen");
        const batches = await startCollect(opts({ paths: [link, join(dir, kept)], gitignore: true }));
        const ignored = () => watchers[0].isIgnored(join(link, "a.txt"), false);
        const states = [ignored()];
        files(dir, { "in/gen/new.txt": "1" }); // an event judged by the rules where the link leads now
        await watchers[0].flush();

        watchers[0].setPaths([join(dir, kept)]);
        await watchers[0].flush();
        rmSync(link);
        leadTo("src");
        watchers[0].setPaths([link, join(dir, kept)]);
        await watchers[0].flush();
        batches.length = 0;
        files(dir, { "in/src/new.txt": "1" });
        await watchers[0].flush();
        const events = relEvents(batches, dir);
        states.push(ignored());

        expect({ states, events }).toEqual({ states: [true, false], events: ["create up/link/new.txt"] });
      },
    );

    it.skipIf(WINDOWS).each([
      { kept: "up", read: "at a flush()" },
      { kept: "up", read: "by its event" }, // FSEvents tells of a repository's own files
      { kept: "up/link/own", read: "at a flush()" },
    ])(
      "applies the changed rules of a repository below a link watched no more, read $read, under the root still watched: $kept",
      async ({ kept, read }) => {
        const dir = freshDir(); // in no repository
        files(dir, { "in/.git/": "", "in/pkg/own/.git/info/exclude": "", "in/pkg/own/a.txt": "1", "up/f": "1" });
        const link = join(dir, "up", "link");
        symlinkSync(join(dir, "in", "pkg"), link);
        const batches = await startCollect(
          opts({ paths: [link, join(dir, kept)], gitignore: true, followSymlinks: true }),
        );
        watchers[0].setPaths([join(dir, kept)]);
        await watchers[0].flush();
        await watchers[0].flush();
        batches.length = 0;

        files(dir, { "in/pkg/own/.git/info/exclude": "a.txt\n" });
        const after = read === "by its event" ? ["update up/f"] : [];
        if (after.length !== 0) {
          files(dir, { "up/f": "22" });
          await waitFor(() => has(batches, join(dir, "up", "f"), "update")); // told after the event before it
        }
        await watchers[0].flush();

        expect(relEvents(batches, dir)).toEqual(["delete up/link/own/a.txt", ...after]);
      },
    );

    it.skipIf(WINDOWS)("follows a root's way out of a repository and back while it runs", async () => {
      const dir = freshDir();
      const out = freshDir(); // in no repository
      files(out, { "pkg/r/a.log": "1", "pkg/r/b.txt": "1" });
      files(dir, { ".git/": "", ".gitignore": "*.log\n", "pkg/r/a.log": "1", "pkg/r/b.txt": "1" });
      const root = join(dir, "pkg", "r");
      await startCollect(opts({ paths: root, gitignore: true }));
      const ignored = () => watchers[0].isIgnored(join(root, "a.log"), false);
      const states = [ignored()];

      renameSync(join(dir, "pkg"), join(dir, "was"));
      symlinkSync(join(out, "pkg"), join(dir, "pkg"));
      await watchers[0].flush();
      states.push(ignored());
      rmSync(join(dir, "pkg"));
      renameSync(join(dir, "was"), join(dir, "pkg"));
      await watchers[0].flush();
      states.push(ignored());

      expect(states).toEqual([true, false, true]);
    });

    it("ends a work tree where the .git of a root's parent folder is removed", async () => {
      const plain = freshDir(); // outside every work tree
      files(plain, { ".git/HEAD": "h", "r/.gitignore": "*.log\n", "r/w.log": "1", "r/node_modules/m.js": "1" });
      const batches = await startCollect(opts({ paths: join(plain, "r"), gitignore: true }));

      rmSync(join(plain, ".git"), { recursive: true });
      await watchers[0].flush();

      expect(relEvents(batches, join(plain, "r"))).toEqual([
        "create w.log",
        "delete node_modules/m.js",
        "update .gitignore",
      ]);
    });

    it("applies a changed .gitignore between a root and a nested root inside a folder it ignores", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "vendor/\n",
        "vendor/.gitignore": "lib/*.log\n",
        "vendor/lib/x.log": "1",
      });
      const batches = await startCollect(opts({ paths: [dir, join(dir, "vendor", "lib")], gitignore: true }));

      await written(dir, { "vendor/.gitignore": "# none\n" });

      expect(relEvents(batches, dir)).toEqual(["create vendor/lib/x.log"]);
    });

    it.each([
      ["a nested repository", { "sub/.git/HEAD": "h" }],
      ["a plain folder", {}],
    ])(
      "reports the files of %s an outer .gitignore starts ignoring deleted, and created by its rules then when let back in",
      async (_kind, extra) => {
        const dir = freshDir();
        files(dir, {
          ".git/": "",
          ".gitignore": "# none\n",
          ...extra,
          "sub/.gitignore": "*.log\n",
          "sub/b.txt": "b",
          "sub/x.log": "x",
        });
        const batches = await startCollect(opts({ paths: dir, gitignore: true }));

        await written(dir, { ".gitignore": "sub/\n" });
        const ignoring = relEvents(batches.splice(0), dir);
        await written(dir, { "sub/.gitignore": "*.tmp\n" }); // edited while ignored: read at the let-in
        const meanwhile = relEvents(batches.splice(0), dir);
        await written(dir, { ".gitignore": "# none\n" });

        expect([ignoring, meanwhile, relEvents(batches, dir)]).toEqual([
          ["delete sub/.gitignore", "delete sub/b.txt", "update .gitignore"],
          [],
          ["create sub/.gitignore", "create sub/b.txt", "create sub/x.log", "update .gitignore"],
        ]);
      },
    );

    it("applies a changed .gitignore that ignores itself, reporting nothing for the file", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": ".gitignore\n*.log\n", "a.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": ".gitignore\n" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "a.log": "22" });
      const updated = relEvents(batches.splice(0), dir);
      await watchers[0].flush(); // a change one flush late shows here; one never reported shows nowhere

      expect([kept, updated, relEvents(batches, dir)]).toEqual([["create a.log"], ["update a.log"], []]);
    });

    it("applies a changed .gitignore that an outer rule ignores", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "sub/.gitignore\n",
        "sub/.gitignore": "*.txt\n",
        "sub/c.txt": "c",
        "sub/d.md": "d",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/.gitignore": "*.md\n" });

      expect(relEvents(batches, dir)).toEqual(["create sub/c.txt", "delete sub/d.md"]);
    });

    it("reports nothing when a repository inside an ignored folder changes its info/exclude", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "vendor/\n",
        "vendor/pkg/.git/info/exclude": "",
        "vendor/pkg/a.js": "a",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      watchers[0].isIgnored(join(dir, "vendor", "pkg", "a.js")); // reads vendor/pkg's git files while vendor is ignored

      await written(dir, { "vendor/pkg/.git/info/exclude": "*.md\n" });

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("applies a changed info/exclude of a nested repository to that repository only", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "sub/.git/info/exclude": "", "sub/s.log": "1", "t.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/.git/info/exclude": "*.log\n" });

      expect(relEvents(batches, dir)).toEqual(["delete sub/s.log"]);
    });
  });

  describe(`Watcher [${label}] — ignore (prefix & combined)`, () => {
    it("ignores a folder an absolute path in ignore names, and its subtree", async () => {
      const dir = freshDir();
      const ignored = join(dir, "ignored");
      mkdirSync(ignored, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [ignored] }));

      writeFileSync(join(ignored, "a.txt"), "a");
      writeFileSync(join(dir, "kept.txt"), "k");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(ignored, "a.txt"))).toBe(false);
    });

    it("reports nothing for a root listed inside a folder an absolute ignore path names, even when it is removed and recreated", async () => {
      const dir = freshDir();
      const inner = join(dir, "ign", "x");
      const kept = join(dir, "kept");
      mkdirSync(inner, { recursive: true });
      mkdirSync(kept);
      const batches = await startCollect(opts({ paths: [inner, kept], ignore: [join(dir, "ign")], directories: true }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "ign"), { recursive: true });
      await w.flush();
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(kept, "k.txt"), "k");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept/k.txt",
      ]);
    });

    it("applies an absolute path and globs in ignore together", async () => {
      const dir = freshDir();
      const pdir = join(dir, "pfx");
      mkdirSync(pdir, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [pdir, "**/*.tmp", "*.log"] }));

      writeFileSync(join(pdir, "x.txt"), "x"); // the absolute path
      writeFileSync(join(dir, "y.tmp"), "y");
      writeFileSync(join(dir, "z.log"), "z");
      writeFileSync(join(dir, "keep.txt"), "k"); // kept

      await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
      await watchers[watchers.length - 1].flush();
      expect(has(batches, join(pdir, "x.txt"))).toBe(false);
      expect(has(batches, join(dir, "y.tmp"))).toBe(false);
      expect(has(batches, join(dir, "z.log"))).toBe(false);
    });
  });
}
