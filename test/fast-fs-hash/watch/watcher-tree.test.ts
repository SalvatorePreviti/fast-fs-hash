import {
  appendFileSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { WATCH_BACKENDS } from "./_backends";
import { renameSync } from "./_fs-steps";
import { waitFor } from "./_wait-for";
import {
  CASE_INSENSITIVE,
  WINDOWS,
  watchers,
  freshDir,
  toPosix,
  firmlinked,
  HAS_FIRMLINK,
  rawOf,
  startCollect,
  has,
  seenIn,
  netIn,
  shortPath,
  backendKit,
  useWatchFolders,
} from "./_watcher-kit";

useWatchFolders();

for (const backend of WATCH_BACKENDS) {
  const { label, opts } = backendKit(backend);

  describe(`Watcher [${label}] — tree mode`, () => {
    it("detects file creation under a watched root", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      const file = join(dir, "new.txt");
      writeFileSync(file, "hello");

      await waitFor(() => has(batches, file, "create"));
      expect(has(batches, file, "create")).toBe(true);
    });

    it("detects file updates (content change)", async () => {
      const dir = freshDir();
      const file = join(dir, "a.txt");
      writeFileSync(file, "one");

      const batches = await startCollect(opts({ paths: dir }));

      writeFileSync(file, "one-two-three"); // different size → guaranteed change
      await waitFor(() => has(batches, file, "update"));
      expect(has(batches, file, "update")).toBe(true);
    });

    it("detects file deletion", async () => {
      const dir = freshDir();
      const file = join(dir, "gone.txt");
      writeFileSync(file, "bye");

      const batches = await startCollect(opts({ paths: dir }));

      rmSync(file);
      await waitFor(() => has(batches, file, "delete"));
      expect(has(batches, file, "delete")).toBe(true);
    });

    it.each([
      { name: "a file", from: "a.txt", to: "A.txt", file: "", expected: ["create A.txt", "delete a.txt"] },
      { name: "a folder", from: "a", to: "A", file: "x.txt", expected: ["create A/x.txt", "delete a/x.txt"] },
    ])(
      "reports a rename that only changes $name's case as the old name's delete and the new name's create, without a flush()",
      async (c) => {
        const dir = freshDir();
        if (c.file) {
          mkdirSync(join(dir, c.from));
          writeFileSync(join(dir, c.from, c.file), "1");
        } else {
          writeFileSync(join(dir, c.from), "1");
        }
        const batches = await startCollect(opts({ paths: dir }));

        renameSync(join(dir, c.from), join(dir, c.to));
        await waitFor(() => seenIn(dir, batches).length >= 2);

        expect(seenIn(dir, batches).sort()).toEqual(c.expected);
      },
    );

    it.runIf(WINDOWS)(
      "reports files reached through their 8.3 short names by their long names, without a flush()",
      async (ctx) => {
        const dir = freshDir();
        const outside = join(dir, "..", `${basename(dir)}-out.txt`);
        mkdirSync(join(dir, "a long folder name"));
        mkdirSync(join(dir, "an ignored folder"));
        writeFileSync(join(dir, "a long file name.txt"), "1");
        writeFileSync(join(dir, "an ignored folder", "y.txt"), "1");
        const file = shortPath(join(dir, "a long file name.txt"));
        if (basename(file) === "a long file name.txt") {
          ctx.skip("this volume makes no 8.3 names");
        }
        const batches = await startCollect(opts({ paths: dir, ignore: ["an ignored folder"] }));
        const put = (path: string) => {
          writeFileSync(outside, "1");
          renameSync(outside, path); // in whole: a write after the create could be a second event
        };
        const steps: [() => void, string[]][] = [
          [() => put(join(dir, "notes.txt~")), ["create notes.txt~"]],
          [() => appendFileSync(file, "2"), ["update a long file name.txt"]],
          [
            () => {
              appendFileSync(join(shortPath(join(dir, "an ignored folder")), "y.txt"), "2");
              put(join(shortPath(join(dir, "a long folder name")), "x.txt"));
            },
            ["create a long folder name/x.txt"],
          ],
          [
            () => renameSync(file, join(dir, "a long file name 2.txt")), // may take the alias the rename frees
            ["create a long file name 2.txt", "delete a long file name.txt"],
          ],
          [() => rmSync(shortPath(join(dir, "a long file name 2.txt"))), ["delete a long file name 2.txt"]],
          [() => put(join(dir, "end.txt")), ["create end.txt"]], // lands after anything the step before reported
        ];
        for (const [act, expected] of steps) {
          act();
          await waitFor(() => seenIn(dir, batches).length >= expected.length);
          expect(netIn(dir, batches.splice(0))).toEqual(expected);
        }
      },
    );

    it.runIf(WINDOWS)(
      "reports a file root's writes made through its 8.3 short name, without a flush()",
      async (ctx) => {
        const dir = freshDir();
        const root = join(dir, "a long file name.txt");
        writeFileSync(root, "1");
        const file = shortPath(root);
        if (basename(file) === basename(root)) {
          ctx.skip("this volume makes no 8.3 names");
        }
        const batches = await startCollect(opts({ paths: root }));

        appendFileSync(file, "2");
        await waitFor(() => seenIn(dir, batches).length > 0);

        expect(seenIn(dir, batches)).toEqual(["update a long file name.txt"]);
      },
    );

    it.skipIf(!CASE_INSENSITIVE).each([
      { name: "a folder root", from: "a", to: "A", file: "a/x.txt", seen: "update a/x.txt" },
      { name: "a file root", from: "a.txt", to: "A.txt", file: "a.txt", seen: "update a.txt" },
    ])("keeps reporting the writes in $name renamed only in case, without a flush()", async (c) => {
      const dir = freshDir();
      if (c.file !== c.from) {
        mkdirSync(join(dir, c.from));
      }
      writeFileSync(join(dir, c.file), "1");
      const batches = await startCollect(opts({ paths: join(dir, c.from), alwaysStat: true }));
      const file = toPosix(join(dir, c.file));
      const sized = (size: number) => batches.some((b) => b.events.some((e) => e.path === file && e.size === size));

      renameSync(join(dir, c.from), join(dir, c.to));
      writeFileSync(join(dir, c.file), "22");
      await waitFor(() => sized(2)); // each step waits for its own write, not a half of the one before
      const first = seenIn(dir, batches.splice(0));
      writeFileSync(join(dir, c.file), "333");
      await waitFor(() => sized(3));

      expect([...first, ...seenIn(dir, batches)]).toEqual([c.seen, c.seen]);
    });

    it.skipIf(!CASE_INSENSITIVE)(
      "reports a file root spelled in another case than on disk by its updates when saved atomically",
      async () => {
        const dir = freshDir();
        writeFileSync(join(dir, "foo.txt"), "1");
        const root = join(dir, "Foo.txt");
        const batches = await startCollect(opts({ paths: root }));
        const w = watchers[watchers.length - 1];

        writeFileSync(join(dir, "tmp"), "22");
        renameSync(join(dir, "tmp"), join(dir, "foo.txt"));
        await w.flush();
        const first = seenIn(dir, batches.splice(0));
        writeFileSync(join(dir, "foo.txt"), "333");
        await w.flush();

        expect([...first, ...seenIn(dir, batches)]).toEqual(["update Foo.txt", "update Foo.txt"]);
      },
    );

    it("watches a folder moved in over a folder of the same name", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["stage"] }));
      const w = watchers[watchers.length - 1];
      const seen = () => batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));

      mkdirSync(join(dir, "stage")); // the root's own change comes first, then the folder's removal
      writeFileSync(join(dir, "stage", "n.txt"), "1");
      rmSync(join(dir, "sub"), { recursive: true });
      renameSync(join(dir, "stage"), join(dir, "sub"));
      await w.flush();
      const moved = seen().sort();
      batches.splice(0);
      writeFileSync(join(dir, "sub", "n.txt"), "22");
      await w.flush();

      expect({ moved, after: seen() }).toEqual({
        moved: ["create sub/n.txt", "delete sub/f.txt"],
        after: ["update sub/n.txt"],
      });
    });

    it("reports a folder moved into the tree and out again by its files, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(join(dir, "out", "m"), { recursive: true });
      mkdirSync(root);
      writeFileSync(join(dir, "out", "m", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));

      renameSync(join(dir, "out", "m"), join(root, "m"));
      await waitFor(() => seenIn(root, batches).includes("create m/f.txt"));
      const movedIn = seenIn(root, batches.splice(0));
      renameSync(join(root, "m"), join(dir, "out", "n"));
      await waitFor(() => seenIn(root, batches).includes("delete m/f.txt"));

      expect([...movedIn, ...seenIn(root, batches)]).toEqual(["create m/f.txt", "delete m/f.txt"]);
    });

    it("delivers writes behind a followed symlink to a folder and to a file outside the root, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "file.txt"), "1");
      symlinkSync(join(dir, "t"), join(root, "L"));
      symlinkSync(join(dir, "file.txt"), join(root, "F"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      await watchers[watchers.length - 1].flush(); // FSEvents may report the setup's links late
      batches.length = 0;

      const put = (path: string, text: string): void => {
        writeFileSync(join(dir, "stage"), text); // whole, then renamed in: never seen empty
        renameSync(join(dir, "stage"), path);
      };
      put(join(dir, "t", "f.txt"), "22");
      put(join(dir, "t", "g.txt"), "1");
      put(join(dir, "file.txt"), "22");
      await waitFor(() => seenIn(root, batches).length >= 3);

      expect(seenIn(root, batches).sort()).toEqual(["create L/g.txt", "update F", "update L/f.txt"]);
    });

    it("delivers writes behind a followed symlink in a root add() watches, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const added = join(dir, "added");
      mkdirSync(root);
      mkdirSync(added);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t"), join(added, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      w.add(added);
      await w.flush();
      batches.length = 0;

      writeFileSync(join(dir, "stage"), "22"); // whole, then renamed in: never seen empty
      renameSync(join(dir, "stage"), join(dir, "t", "f.txt"));
      await waitFor(() => seenIn(added, batches).length >= 1);

      expect(seenIn(added, batches)).toEqual(["update L/f.txt"]);
    });

    it("keeps following a kept root's symlinks and stops following a removed root's when setPaths() swaps one root", async () => {
      const dir = freshDir();
      const roots = ["kept", "removed", "added"].map((name) => join(dir, name));
      for (const [i, root] of roots.entries()) {
        mkdirSync(root);
        mkdirSync(join(dir, `t${i}`));
        writeFileSync(join(dir, `t${i}`, "f.txt"), "1");
        symlinkSync(join(dir, `t${i}`), join(root, "L"));
      }
      const batches = await startCollect(opts({ paths: roots.slice(0, 2), followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      w.setPaths([roots[0], roots[2]]);
      await w.flush();
      const swapped = seenIn(dir, batches).sort();
      batches.length = 0;

      for (let i = 0; i < 3; ++i) {
        writeFileSync(join(dir, `t${i}`, "f.txt"), "22");
      }
      await w.flush();

      expect({ swapped, written: seenIn(dir, batches).sort() }).toEqual({
        swapped: [],
        written: ["update added/L/f.txt", "update kept/L/f.txt"],
      });
    });

    it("keeps following a symlink a dropped root named once setPaths() leaves only the root it is in", async () => {
      const dir = freshDir();
      const kept = join(dir, "kept");
      const link = join(kept, "L");
      mkdirSync(kept);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      const batches = await startCollect(opts({ paths: [kept, link], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      w.setPaths([kept]);
      await w.flush();
      const dropped = seenIn(dir, batches).sort();
      batches.length = 0;

      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect({ dropped, written: seenIn(dir, batches) }).toEqual({ dropped: [], written: ["update kept/L/f.txt"] });
    });

    it("reports a followed symlinked folder pointed elsewhere by its files, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      for (const t of ["t1", "t2"]) {
        mkdirSync(join(dir, t));
      }
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "1");
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      await watchers[watchers.length - 1].flush(); // FSEvents may report the setup's link late
      batches.length = 0;

      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await waitFor(() => seenIn(root, batches).length >= 2);

      expect(seenIn(root, batches).sort()).toEqual(["create L/b.txt", "delete L/a.txt"]);
    });

    it("keeps watching a file and a folder moved into folders that changed just before", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "d1", "sub"), { recursive: true });
      mkdirSync(join(dir, "d2"));
      writeFileSync(join(dir, "d1", "a.txt"), "1");
      writeFileSync(join(dir, "d1", "sub", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))
          .sort();
      };

      // Each destination folder changes first, so its rescan meets the moved item before the item's own move event.
      writeFileSync(join(dir, "d2", "x.txt"), "1");
      renameSync(join(dir, "d1", "a.txt"), join(dir, "d2", "c.txt"));
      mkdirSync(join(dir, "d2", "n"));
      renameSync(join(dir, "d1", "sub"), join(dir, "d2", "n", "sub"));
      const moved = await step();
      writeFileSync(join(dir, "d2", "c.txt"), "22");
      writeFileSync(join(dir, "d2", "n", "sub", "f.txt"), "22");

      expect({ moved, written: await step() }).toEqual({
        moved: [
          "create d2/c.txt",
          "create d2/n/sub/f.txt",
          "create d2/x.txt",
          "delete d1/a.txt",
          "delete d1/sub/f.txt",
        ],
        written: ["update d2/c.txt", "update d2/n/sub/f.txt"],
      });
    });

    it("reports a symlink in a tree that does not follow links as a file: made, pointed elsewhere, removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const link = join(root, "L");
      mkdirSync(root);
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "22");
      const batches = await startCollect(opts({ paths: root }));
      // The live events up to a marker written after the step's change: a flush() would re-read the tree first. It
      // is renamed in whole, so a poll never reads it half written.
      const step = async (marker: string) => {
        writeFileSync(join(dir, marker), "1");
        renameSync(join(dir, marker), join(root, marker));
        await waitFor(() => has(batches, join(root, marker), "create"));
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };

      symlinkSync(join(dir, "a.txt"), link);
      const made = await step("m1");
      symlinkSync(join(dir, "b.txt"), join(dir, "next")); // one rename: a scan beside JS never finds the link gone
      renameSync(join(dir, "next"), link);
      const repointed = await step("m2");
      writeFileSync(join(dir, "b.txt"), "333"); // the target, outside the root: nothing for the link
      rmSync(link);

      expect({ made, repointed, removed: await step("m3") }).toEqual({
        made: ["create L", "create m1"],
        repointed: ["create m2", "update L"],
        removed: ["create m3", "delete L"],
      });
    });

    it("reports a symlink pointed elsewhere in a tree that does not follow links by flush()", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "t1.ts"), "one");
      writeFileSync(join(dir, "t2.ts"), "two");
      symlinkSync("t1.ts", join(dir, "ln"));
      // A whole second lutimes sets exactly, the old link's and the new one's; not on Linux and FreeBSD, where such a
      // re-point keeps size and mtime and ext4 or UFS may reuse its inode, a gap no field closes yet.
      const at = new Date(2001, 0, 1);
      const pin = (path: string) => !["linux", "freebsd"].includes(process.platform) && lutimesSync(path, at, at);
      pin(join(dir, "ln"));
      // poll scans only at flush(): an interval scan before the new link is pinned would report it twice.
      const batches = await startCollect(opts({ paths: dir, followSymlinks: false, pollIntervalMs: 60_000 }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(dir, "t1.ts"), "one!"); // the target written: the link itself is unchanged
      await w.flush();
      const written = seenIn(dir, batches.splice(0)).sort();
      w.pause(); // a delete delivered between the two steps would split the re-point
      rmSync(join(dir, "ln"));
      symlinkSync("t2.ts", join(dir, "ln")); // as ln -sf does, the target's name as long
      pin(join(dir, "ln")); // as a re-point within one tick of the clock leaves it

      await w.flush();
      expect({ written, repointed: seenIn(dir, batches) }).toEqual({
        written: ["update t1.ts"],
        repointed: ["update ln"],
      });
    });

    it("reports nothing for a symlink, not followed, whose times are set to what they were", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "t.ts"), "one");
      symlinkSync("t.ts", join(dir, "ln"));
      const at = new Date(2001, 0, 1);
      lutimesSync(join(dir, "ln"), at, at);
      const batches = await startCollect(opts({ paths: dir, followSymlinks: false }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      lutimesSync(join(dir, "ln"), at, at); // a record of the link: read again, as the first scan read it
      await w.flush();

      expect(seenIn(dir, batches)).toEqual([]);
    });

    it("reports an unfollowed symlink to a file, a folder or nothing as a file with its own size and mtime", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "d"));
      writeFileSync(join(dir, "d", "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root, alwaysStat: true, directories: true }));
      const w = watchers[watchers.length - 1];

      symlinkSync(join(dir, "f.txt"), join(root, "F"));
      symlinkSync(join(dir, "d"), join(root, "D"), "dir");
      symlinkSync(join(dir, "missing"), join(root, "M"));
      await w.flush();

      // Windows lists a link with no size, where Node's lstat gives its target's length: its mtime only there.
      const size = (n: number | undefined) => (process.platform === "win32" ? "-" : n);
      const own = (name: string) => {
        const st = lstatSync(join(root, name));
        return `create ${name} ${size(st.size)} ${st.mtimeMs}`;
      };
      expect(
        batches
          .flatMap((b) =>
            b.events.map(
              (e) => `${e.type} ${toPosix(relative(root, e.path))}${e.isDir ? "/" : ""} ${size(e.size)} ${e.mtimeMs}`,
            ),
          )
          .sort(),
      ).toEqual([own("D"), own("F"), own("M")]);
    });

    it("reports a followed symlinked folder's link made, pointed elsewhere or removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t1"));
      mkdirSync(join(dir, "t2"));
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "22");
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = () =>
        batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();

      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await w.flush();
      const retargeted = step();
      symlinkSync(join(dir, "t1"), join(root, "M"));
      await w.flush();
      const linked = step();
      rmSync(join(root, "L"));
      await w.flush();

      expect({ retargeted, linked, unlinked: step() }).toEqual({
        retargeted: ["create L/b.txt", "delete L/a.txt"],
        linked: ["create M/a.txt"],
        unlinked: ["delete L/b.txt"],
      });
    });

    it("reports writes behind a followed symlinked folder live, nested links too, before and after it is pointed elsewhere", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      for (const t of ["t1", "t2", "t3"]) {
        mkdirSync(join(dir, t));
      }
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "22");
      writeFileSync(join(dir, "t3", "c.txt"), "1");
      symlinkSync(join(dir, "t3"), join(dir, "t1", "N"));
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = () =>
        batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      await w.flush(); // FSEvents may report the setup's links late: their rescan would read the writes below
      step();

      writeFileSync(join(dir, "t1", "a.txt"), "11");
      writeFileSync(join(dir, "t3", "c.txt"), "22");
      await w.flush();
      const written = step();
      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await w.flush();
      step();
      writeFileSync(join(dir, "t2", "b.txt"), "333");
      await w.flush();

      expect({ written, writtenAfter: step() }).toEqual({
        written: ["update L/N/c.txt", "update L/a.txt"],
        writtenAfter: ["update L/b.txt"],
      });
    });

    it("watches a followed symlinked folder once its missing target appears, and after the target is replaced or recreated", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      symlinkSync(target, join(root, "L"), "dir"); // Windows makes a link to a missing target a file link
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return netIn(root, batches.splice(0));
      };
      await step(); // FSEvents may report the setup's link late

      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "1");
      const appeared = await step();
      writeFileSync(join(target, "a.txt"), "22");
      const written = await step();
      renameSync(target, join(dir, "old"));
      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "333");
      const replaced = await step();
      writeFileSync(join(target, "a.txt"), "4444");
      const writtenAfterReplace = await step();
      rmSync(target, { recursive: true });
      const removed = await step();
      mkdirSync(target);
      writeFileSync(join(target, "b.txt"), "1");
      const recreated = await step();
      writeFileSync(join(target, "b.txt"), "22");

      // A scan between the rename and the new file sees neither, and tells both.
      expect([["update L/a.txt"], ["create L/a.txt", "delete L/a.txt"]]).toContainEqual(replaced);
      expect({ appeared, written, writtenAfterReplace, removed, recreated, last: await step() }).toEqual({
        appeared: ["create L/a.txt"],
        written: ["update L/a.txt"],
        writtenAfterReplace: ["update L/a.txt"],
        removed: ["delete L/a.txt"],
        recreated: ["create L/b.txt"],
        last: ["update L/b.txt"],
      });
    });

    it("reports a file under every followed symlink path that reaches it", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(join(root, "s"), { recursive: true });
      mkdirSync(join(root, "c"));
      mkdirSync(join(target, "y"), { recursive: true });
      writeFileSync(join(root, "s", "s.txt"), "1");
      writeFileSync(join(target, "a.txt"), "1");
      writeFileSync(join(target, "y", "f.txt"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      symlinkSync(join(root, "s"), join(root, "K"));
      symlinkSync(join(target, "y"), join(root, "c", "b"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      writeFileSync(join(target, "a.txt"), "22");
      writeFileSync(join(target, "y", "f.txt"), "22");
      writeFileSync(join(root, "s", "s.txt"), "22");
      const written = await step();
      symlinkSync(target, join(root, "N"));
      const linked = await step();
      rmSync(join(target, "y", "f.txt"));

      expect({ written, linked, removed: await step() }).toEqual({
        written: [
          "update K/s.txt",
          "update L/a.txt",
          "update L/y/f.txt",
          "update M/a.txt",
          "update M/y/f.txt",
          "update c/b/f.txt",
          "update s/s.txt",
        ],
        linked: ["create N/a.txt", "create N/y/f.txt"],
        removed: ["delete L/y/f.txt", "delete M/y/f.txt", "delete N/y/f.txt", "delete c/b/f.txt"],
      });
    });

    it("reports a nested root's followed symlink to the outer root's parent without the outer root under it", async () => {
      const dir = freshDir();
      const outer = join(dir, "a");
      mkdirSync(join(outer, "x"), { recursive: true });
      writeFileSync(join(outer, "y.txt"), "1");
      writeFileSync(join(dir, "s.txt"), "1");
      symlinkSync(dir, join(outer, "x", "L"));
      const batches = await startCollect(opts({ paths: [outer, join(outer, "x")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(outer, "y.txt"), "22");
      writeFileSync(join(dir, "s.txt"), "22");
      await w.flush();

      // a is on the path x/L/a: a cycle, whichever root's walk meets it.
      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(outer, e.path))}`)).sort(),
      ).toEqual(["update x/L/s.txt", "update y.txt"]);
    });

    it("keeps reporting a file through a followed symlink after another symlink to its folder is removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      rmSync(join(root, "L"));
      const unlinked = await step();
      writeFileSync(join(target, "a.txt"), "22");

      expect({ unlinked, written: await step() }).toEqual({
        unlinked: ["delete L/a.txt"],
        written: ["update M/a.txt"],
      });
    });

    it("ignores a file under one followed symlink path only where a glob names that path", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      mkdirSync(target);
      writeFileSync(join(target, "a.log"), "1");
      writeFileSync(join(target, "b.log"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      // Each path's walk skips one of the two files: whichever path lists the folder first, the other still sees it.
      const batches = await startCollect(opts({ paths: root, followSymlinks: true, ignore: ["L/a.*", "M/b.*"] }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's links late
      batches.splice(0);

      writeFileSync(join(target, "a.log"), "22");
      writeFileSync(join(target, "b.log"), "22");
      await w.flush();

      expect(netIn(root, batches)).toEqual(["update L/b.log", "update M/a.log"]);
    });

    it("reports files under a followed symlink to the root's parent by the paths the symlink root's new target leaves", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      for (const t of ["a", "b"]) {
        mkdirSync(join(dir, t, "x"), { recursive: true });
        symlinkSync(dir, join(dir, t, "x", "L"));
      }
      writeFileSync(join(dir, "a", "f.txt"), "1");
      writeFileSync(join(dir, "b", "g.txt"), "1");
      symlinkSync(join(dir, "a"), root);
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      rmSync(root);
      symlinkSync(join(dir, "b"), root);
      const repointed = await step();
      writeFileSync(join(dir, "a", "f.txt"), "22");
      writeFileSync(join(dir, "b", "g.txt"), "22");

      // A folder on a path's own way down is a cycle: before, root is a (x/L/a skipped), after, b (x/L/b skipped).
      expect({ repointed, written: await step() }).toEqual({
        repointed: ["create g.txt", "create x/L/a/f.txt", "delete f.txt", "delete x/L/b/g.txt"],
        written: ["update g.txt", "update x/L/a/f.txt"],
      });
    });

    it("watches a followed symlink to a file through its target's save, removal and recreation", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "f.txt");
      mkdirSync(root);
      writeFileSync(target, "1");
      symlinkSync(target, join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      writeFileSync(join(dir, "f.tmp"), "22");
      renameSync(join(dir, "f.tmp"), target);
      const saved = await step();
      rmSync(target);
      const removed = await step();
      writeFileSync(target, "333");
      const recreated = await step();
      writeFileSync(target, "4444");

      // The batches as delivered name the cause at a load failure: under load the last write was once unreported.
      expect({ saved, removed, recreated, written: await step() }, JSON.stringify(rawOf(batches))).toEqual({
        saved: ["update L"],
        removed: ["delete L"],
        recreated: ["create L"],
        written: ["update L"],
      });
    });

    it.skipIf(!HAS_FIRMLINK)("reports a root spelled through a firmlink in that spelling", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "f.txt"), "1");
      const root = firmlinked(dir);
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step();

      writeFileSync(join(dir, "f.txt"), "22");
      const written = await step();
      writeFileSync(join(dir, "g.txt"), "1");

      expect({ written, created: await step() }).toEqual({ written: ["update f.txt"], created: ["create g.txt"] });
    });

    it("watches each followed symlink to a hard-linked file through its own target", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "e1"));
      mkdirSync(join(dir, "e2"));
      writeFileSync(join(dir, "e1", "a"), "1");
      linkSync(join(dir, "e1", "a"), join(dir, "e2", "b"));
      symlinkSync(join(dir, "e1", "a"), join(root, "L1"));
      symlinkSync(join(dir, "e2", "b"), join(root, "L2"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's links late

      writeFileSync(join(dir, "e2", "b.tmp"), "22");
      renameSync(join(dir, "e2", "b.tmp"), join(dir, "e2", "b")); // b is its own file now, a keeps the old one
      const saved = await step();
      writeFileSync(join(dir, "e2", "b"), "333");
      const writtenB = await step();
      writeFileSync(join(dir, "e1", "a"), "4444");

      expect({ saved, writtenB, writtenA: await step() }).toEqual({
        saved: ["update L2"],
        writtenB: ["update L2"],
        writtenA: ["update L1"],
      });
    });

    it.skipIf(!HAS_FIRMLINK)(
      "watches a folder two symlinks reach by both paths when one spells it through a firmlink, in either order",
      async () => {
        const seen: Record<string, string[][]> = {};
        for (const [plain, firm] of [
          ["a", "b"],
          ["b", "a"],
        ]) {
          const dir = freshDir();
          const root = join(dir, "root");
          mkdirSync(root);
          mkdirSync(join(dir, "t"));
          symlinkSync(join(dir, "t"), join(root, plain));
          symlinkSync(firmlinked(join(dir, "t")), join(root, firm));
          const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
          const w = watchers[watchers.length - 1];
          const step = async () => {
            await w.flush();
            return batches
              .splice(0)
              .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
              .sort();
          };
          await step(); // FSEvents may report the setup's links late
          writeFileSync(join(dir, "t", "f.txt"), "1");
          const created = await step();
          writeFileSync(join(dir, "t", "f.txt"), "22");
          seen[`plain ${plain}`] = [created, await step()];
        }
        expect(seen).toEqual({
          "plain a": [
            ["create a/f.txt", "create b/f.txt"],
            ["update a/f.txt", "update b/f.txt"],
          ],
          "plain b": [
            ["create a/f.txt", "create b/f.txt"],
            ["update a/f.txt", "update b/f.txt"],
          ],
        });
      },
    );

    it.skipIf(!HAS_FIRMLINK)("watches a folder a symlink reaches through a firmlink, under the link", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(firmlinked(join(dir, "t")), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      writeFileSync(join(dir, "t", "f.txt"), "22");
      const written = await step();
      writeFileSync(join(dir, "t", "g.txt"), "1");

      expect({ written, created: await step() }).toEqual({ written: ["update L/f.txt"], created: ["create L/g.txt"] });
    });

    it("reports nothing behind a symlink back to the root made inside it, with followSymlinks", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      writeFileSync(join(root, "r.txt"), "1");
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      mkdirSync(join(root, "d"));
      symlinkSync(root, join(root, "d", "up"));
      await w.flush();
      writeFileSync(join(root, "r.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))).toEqual([
        "update r.txt",
      ]);
    });

    it("reports a write in the root once when a followed symlink in it points at the root's parent folder", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      writeFileSync(join(root, "r.txt"), "1");
      writeFileSync(join(dir, "s.txt"), "1");
      symlinkSync(dir, join(root, "up"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(root, "r.txt"), "22");
      writeFileSync(join(dir, "s.txt"), "22");
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`)).sort(),
      ).toEqual(["update r.txt", "update up/s.txt"]);
    });

    it("reports a folder replaced by a symlink to a file as its files deleted and the link created, nothing for its target", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(join(root, "d"), { recursive: true });
      writeFileSync(join(root, "d", "x.txt"), "1");
      writeFileSync(join(dir, "t.txt"), "1");
      const batches = await startCollect(opts({ paths: root, followSymlinks: false }));
      const w = watchers[watchers.length - 1];

      rmSync(join(root, "d"), { recursive: true });
      symlinkSync(join(dir, "t.txt"), join(root, "d"));
      await w.flush();
      writeFileSync(join(dir, "t.txt"), "22");
      await w.flush();

      expect(seenIn(root, batches).sort()).toEqual(["create d", "delete d/x.txt"]);
    });

    it.each(["folder", "file"])(
      "reports folders replaced at once by a symlink to a %s as created links with their own size, then deleted",
      async (kind) => {
        const dir = freshDir();
        const root = join(dir, "root");
        const target = join(dir, "target");
        if (kind === "folder") {
          mkdirSync(target);
          writeFileSync(join(target, "t.txt"), "1");
        } else {
          writeFileSync(target, "1");
        }
        const names = ["d1", "d2", "d3"];
        for (const name of names) {
          mkdirSync(join(root, name), { recursive: true });
          writeFileSync(join(root, name, "x.txt"), "1");
        }
        const batches = await startCollect(opts({ paths: root, alwaysStat: true }));
        const w = watchers[watchers.length - 1];
        const seen = () =>
          batches
            .splice(0)
            .flatMap((b) => b.events)
            .map(
              (e) =>
                `${e.type} ${toPosix(relative(root, e.path))}${e.type === "create" && !WINDOWS ? ` ${e.size}` : ""}`,
            )
            .sort();

        for (const name of names) {
          rmSync(join(root, name), { recursive: true });
          symlinkSync(target, join(root, name)); // no wait: a rescan of the folder meets the link
        }
        const linkSize = WINDOWS ? "" : ` ${lstatSync(join(root, names[0])).size}`; // the link's own, not the target's
        await w.flush();
        const replaced = seen();
        for (const name of names) {
          rmSync(join(root, name));
        }
        await w.flush();

        expect({ replaced, removed: seen() }).toEqual({
          replaced: names.flatMap((n) => [`create ${n}${linkSize}`, `delete ${n}/x.txt`]).sort(),
          removed: names.map((n) => `delete ${n}`),
        });
      },
    );

    // Regression: FSEvents reports *physical* paths, so a root reached through a
    // symlink (on macOS even /tmp) came back resolved. known_, the ignore prefixes
    // and the files-set filter are all keyed on the caller's spelling, so unmapped
    // paths matched nothing — files mode never fired and every event read as a
    // create of an unknown file. Both backends must echo the caller's spelling.
    describe("symlinked root", () => {
      const linked = (): { link: string; file: string } => {
        const dir = freshDir();
        const real = join(dir, "real");
        const link = join(dir, "link");
        mkdirSync(real, { recursive: true });
        writeFileSync(join(real, "a.txt"), "one");
        symlinkSync(real, link);
        return { link, file: join(link, "a.txt") };
      };

      it("reports paths under the root as spelled, not resolved", async () => {
        const { link, file } = linked();
        const batches = await startCollect(opts({ paths: link }));

        writeFileSync(file, "one-two-three");
        await waitFor(() => batches.length > 0);
        for (const b of batches) {
          for (const p of b.paths) {
            expect(p.startsWith(toPosix(link))).toBe(true);
          }
        }
        expect(has(batches, file, "update")).toBe(true);
      });

      it("still fires files-set mode through the symlink", async () => {
        const { file } = linked();
        const batches = await startCollect(opts({ files: [file] }));

        writeFileSync(file, "one-two-three");
        await waitFor(() => has(batches, file, "update"));
        expect(has(batches, file, "update")).toBe(true);
      });

      it("never reports a root linking to a file as deleted while the link exists", async () => {
        const dir = freshDir();
        const target = join(dir, "target.txt");
        const link = join(dir, "link.txt");
        writeFileSync(target, "one");
        symlinkSync(target, link);
        const batches = await startCollect(opts({ paths: link, followSymlinks: false }));

        writeFileSync(target, "one-two");
        await watchers[watchers.length - 1].flush();

        expect(has(batches, link, "delete")).toBe(false);
      });

      it("reports a file reachable under two roots by both paths", async () => {
        const dir = freshDir();
        const kept = join(dir, "k");
        mkdirSync(join(kept, "sub"), { recursive: true });
        writeFileSync(join(kept, "sub", "f.txt"), "1");
        const alias = join(dir, "alias");
        symlinkSync(join(kept, "sub"), alias);
        const batches = await startCollect(opts({ paths: [kept, alias] }));

        writeFileSync(join(kept, "sub", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(netIn(dir, batches)).toEqual(["update alias/f.txt", "update k/sub/f.txt"]);
      });

      it("reports a file under each of two link roots to one folder", async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "real"), { recursive: true });
        writeFileSync(join(dir, "real", "f.txt"), "1");
        symlinkSync(join(dir, "real"), join(dir, "l1"));
        symlinkSync(join(dir, "real"), join(dir, "l2"));
        const batches = await startCollect(opts({ paths: [join(dir, "l1"), join(dir, "l2")] }));

        writeFileSync(join(dir, "real", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort()).toEqual(
          ["update l1/f.txt", "update l2/f.txt"],
        );
      });

      it("reports a file only under the roots that hold it when a link root's folder sits beside another root", async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "real", "t"), { recursive: true });
        mkdirSync(join(dir, "real", "u"), { recursive: true });
        writeFileSync(join(dir, "real", "t", "g.txt"), "1");
        writeFileSync(join(dir, "real", "u", "f.txt"), "1");
        symlinkSync(join(dir, "real"), join(dir, "lnk"));
        const batches = await startCollect(opts({ paths: [join(dir, "lnk", "t"), join(dir, "real", "u")] }));

        writeFileSync(join(dir, "real", "t", "g.txt"), "22");
        writeFileSync(join(dir, "real", "u", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort()).toEqual(
          ["update lnk/t/g.txt", "update real/u/f.txt"],
        );
      });
    });

    it("detects files created in nested directories", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      const sub = join(dir, "a", "b");
      mkdirSync(sub, { recursive: true });
      const file = join(sub, "deep.txt");
      writeFileSync(file, "x");

      await waitFor(() => has(batches, file, "create"));
      expect(has(batches, file, "create")).toBe(true);
    });

    it("watches a single file passed as a tree-mode root", async () => {
      const dir = freshDir();
      const file = join(dir, "solo.txt");
      writeFileSync(file, "one");

      const batches = await startCollect(opts({ paths: file }));

      writeFileSync(file, "one-two-three-longer"); // size change → guaranteed update
      await waitFor(() => has(batches, file, "update"));
      expect(has(batches, file, "update")).toBe(true);
    });

    it("emits nothing at baseline for pre-existing files", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "pre.txt"), "existing");

      const batches = await startCollect(opts({ paths: dir }));

      await watchers[watchers.length - 1].flush();
      expect(batches.length).toBe(0);
    });

    it("emits absolute forward-slash paths", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      writeFileSync(join(dir, "p.txt"), "1");
      await waitFor(() => batches.length > 0);
      const p = batches[0].events[0].path;
      expect(p.includes("\\")).toBe(false);
      expect(p.endsWith("/p.txt")).toBe(true);
    });
  });
}
