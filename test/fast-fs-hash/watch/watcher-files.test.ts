import { lutimesSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

import { WATCH_BACKENDS } from "./_backends";
import { renameSync } from "./_fs-steps";
import { waitFor } from "./_wait-for";
import {
  watchers,
  freshDir,
  toPosix,
  rawOf,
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

  describe(`Watcher [${label}] — files-set signal mode`, () => {
    it("fires for a member inside a member folder", async () => {
      const dir = freshDir();
      const folder = join(dir, "b");
      const inner = join(folder, "c.txt");
      mkdirSync(folder);
      writeFileSync(inner, "1");
      const batches = await startCollect(opts({ files: [folder, inner] }));

      writeFileSync(inner, "22");
      await watchers[watchers.length - 1].flush();

      expect(has(batches, inner, "update")).toBe(true);
    });

    it("keeps watching members behind a link when the folder holding the link is replaced", async () => {
      const dir = freshDir();
      const target = join(dir, "t");
      mkdirSync(join(target, "d"), { recursive: true });
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(dir, "x"));
      symlinkSync(target, join(dir, "x", "link"));
      writeFileSync(join(dir, "m.txt"), "1");
      const member = join(dir, "x", "link", "f.txt");
      const memberFolder = join(dir, "x", "link", "d");
      const batches = await startCollect(
        // poll scans at a flush() alone: one of its own may see the folder gone between the two renames
        opts({ files: [join(dir, "m.txt"), member, memberFolder], directories: true, pollIntervalMs: 60_000 }),
      );
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      mkdirSync(join(dir, "x2"));
      symlinkSync(target, join(dir, "x2", "link"));
      renameSync(join(dir, "x"), join(dir, "old"));
      renameSync(join(dir, "x2"), join(dir, "x"));
      await w.flush();
      const replaced = step();
      writeFileSync(join(target, "f.txt"), "22");
      rmSync(join(target, "d"), { recursive: true });
      await w.flush();

      expect({ replaced, changed: step().sort() }).toEqual({
        replaced: [],
        changed: [`delete ${toPosix(memberFolder)}`, `update ${toPosix(member)}`],
      });
    });

    it.each([false, true])(
      "watches a listed member that is a symlink to a file elsewhere, as a symlink root is (directories: %s)",
      async (directories) => {
        const dir = freshDir();
        const member = join(dir, "m", "link");
        const target = join(dir, "t");
        mkdirSync(join(dir, "m"));
        mkdirSync(target);
        writeFileSync(join(target, "f.txt"), "1");
        writeFileSync(join(target, "g.txt"), "1");
        symlinkSync(join(target, "f.txt"), member);
        const batches = await startCollect(opts({ files: [member], directories }));
        const w = watchers[watchers.length - 1];
        const step = async () => {
          await w.flush();
          return netIn(dir, batches.splice(0));
        };
        await step(); // FSEvents may report the setup's link late

        writeFileSync(join(target, "f.txt"), "22");
        const written = await step();
        writeFileSync(join(target, "f.tmp"), "333");
        renameSync(join(target, "f.tmp"), join(target, "f.txt"));
        const saved = await step();
        w.pause(); // the two steps delivered as one
        rmSync(member);
        symlinkSync(join(target, "g.txt"), member);
        const repointed = await step();
        w.resume();
        writeFileSync(join(target, "g.txt"), "4444");
        const writtenAfter = await step();
        rmSync(join(target, "g.txt"));
        const removed = await step();
        writeFileSync(join(target, "g.txt"), "1");

        expect({ written, saved, repointed, writtenAfter, removed, recreated: await step() }).toEqual({
          written: ["update m/link"],
          saved: ["update m/link"],
          repointed: ["update m/link"],
          writtenAfter: ["update m/link"],
          removed: ["delete m/link"],
          recreated: ["create m/link"],
        });
      },
    );

    it("reports nothing for a listed member symlink touched itself, its target unchanged (directories: true)", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      const marker = join(dir, "m", "marker.txt");
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "t.txt"), "1");
      writeFileSync(marker, "1");
      symlinkSync(join(dir, "t.txt"), member);
      const batches = await startCollect(opts({ files: [member, marker], directories: true }));

      lutimesSync(member, new Date(2000, 0, 1), new Date(2000, 0, 1)); // the link's own times, not its target's
      writeFileSync(marker, "22"); // the live events up to it: a flush() would re-read the members first
      await waitFor(() => has(batches, marker, "update"));

      expect(seenIn(dir, batches)).toEqual(["update m/marker.txt"]);
    });

    it("reports writes behind a member symlink to a file elsewhere once addFiles() lists it", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      mkdirSync(join(dir, "m"));
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "m", "a.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), member);
      const batches = await startCollect(opts({ files: [join(dir, "m", "a.txt")] }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.addFiles(member);
      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m/link",
      ]);
    });

    it("reports writes behind a member symlink to a file in a subfolder of another member's folder", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      mkdirSync(join(dir, "m"));
      mkdirSync(join(dir, "r", "sub"), { recursive: true });
      writeFileSync(join(dir, "r", "x.txt"), "1");
      writeFileSync(join(dir, "r", "sub", "t.txt"), "1");
      symlinkSync(join(dir, "r", "sub", "t.txt"), member);
      const batches = await startCollect(opts({ files: [member, join(dir, "r", "x.txt")] }));
      await watchers[watchers.length - 1].flush();
      batches.splice(0);

      writeFileSync(join(dir, "stage"), "22"); // whole, then renamed in: never seen empty
      renameSync(join(dir, "stage"), join(dir, "r", "sub", "t.txt"));
      await waitFor(() => batches.length > 0);

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m/link",
      ]);
    });

    it("reports a write behind a member symlink to another member under both after addFiles() lists a file in a new folder", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      for (const sub of ["a", "m", "t"]) {
        mkdirSync(join(dir, sub));
      }
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "a", "x.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), member);
      const batches = await startCollect(opts({ files: [join(dir, "t", "f.txt"), member] }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.addFiles(join(dir, "a", "x.txt")); // its folder comes first among the listed files' folders
      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`)).sort()).toEqual(
        ["update m/link", "update t/f.txt"],
      );
    });

    it("reports a member folder linked to another member folder only when it goes (followSymlinks)", async () => {
      const dir = freshDir();
      const r = join(dir, "x", "r");
      mkdirSync(join(r, "a"), { recursive: true });
      symlinkSync(join(r, "a"), join(r, "b"));
      writeFileSync(join(dir, "x", "m.txt"), "1");
      const batches = await startCollect(
        opts({
          files: [join(dir, "x", "m.txt"), join(r, "a"), join(r, "b")],
          directories: true,
          followSymlinks: true,
        }),
      );
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      renameSync(join(dir, "x"), join(dir, "away"));
      renameSync(join(dir, "away"), join(dir, "x"));
      await w.flush();
      const moved = step();
      rmSync(join(r, "b"));
      await w.flush();

      // The batches as delivered name the cause at a load failure: under load an update of m.txt was once reported.
      expect({ moved, removed: step() }, JSON.stringify(rawOf(batches))).toEqual({
        moved: [],
        removed: [`delete ${toPosix(join(r, "b"))}`],
      });
    });

    it("reports nothing for members in nested member folders moved away and back", async () => {
      const dir = freshDir();
      const x = join(dir, "x");
      const file = join(x, "a", "b", "c.txt");
      mkdirSync(join(x, "a", "b"), { recursive: true });
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ files: [join(x, "a"), join(x, "a", "b"), file] }));
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      renameSync(x, join(dir, "away"));
      renameSync(join(dir, "away"), x);
      await w.flush();
      const moved = step();
      writeFileSync(file, "22");
      await w.flush();

      expect({ moved, written: step() }).toEqual({ moved: [], written: [`update ${toPosix(file)}`] });
    });

    it("reports writes behind a member symlink to a file elsewhere after its folder is moved away and back", async () => {
      const dir = freshDir();
      const x = join(dir, "x");
      const link = join(x, "link");
      mkdirSync(x);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), link);
      const batches = await startCollect(opts({ files: [link] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      renameSync(x, join(dir, "away"));
      const away = await step();
      renameSync(join(dir, "away"), x);
      const back = await step();
      writeFileSync(join(dir, "t", "f.txt"), "22");

      expect({ away, back, written: await step() }).toEqual({
        away: ["delete x/link"],
        back: ["create x/link"],
        written: ["update x/link"],
      });
    });

    it("reports writes behind a member symlink to a file elsewhere after a folder above it is moved away and back", async () => {
      const dir = freshDir();
      const link = join(dir, "r", "sub", "x", "link");
      mkdirSync(join(dir, "r", "sub", "x"), { recursive: true });
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "r", "f.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), link);
      const batches = await startCollect(opts({ files: [join(dir, "r", "f.txt"), link] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      renameSync(join(dir, "r", "sub"), join(dir, "r", "away"));
      renameSync(join(dir, "r", "away"), join(dir, "r", "sub"));
      const moved = await step();
      writeFileSync(join(dir, "t", "f.txt"), "22");

      expect({ moved, written: await step() }).toEqual({ moved: [], written: ["update r/sub/x/link"] });
    });

    it("reports a member folder removed as a folder delete, with directories: true", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));

      rmSync(folder, { recursive: true });
      await watchers[watchers.length - 1].flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)} ${e.isDir}`)),
      ).toEqual(["delete d true"]);
    });

    it("reports a member folder replaced by a file and back as a delete and a create of each kind (directories: true)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [join(dir, "m"), join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "m"), { recursive: true });
      writeFileSync(join(dir, "m"), "file");
      await w.flush();
      const toFile = seenIn(dir, batches.splice(0));
      rmSync(join(dir, "m"));
      mkdirSync(join(dir, "m"));
      await w.flush();

      expect({ toFile, toFolder: seenIn(dir, batches) }).toEqual({
        toFile: ["delete m/", "create m"],
        toFolder: ["delete m", "create m/"],
      });
    });

    it("reports a member folder and the member addFiles() listed inside it deleted when the folder goes (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.addFiles(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update d/x.txt false"],
        removed: ["delete d true", "delete d/x.txt false"],
      });
    });

    it.each([
      ["addFiles() lists it", false],
      ["removeFiles() then addFiles() list it again", true],
    ])("reports a folder holding members deleted when it goes, once %s (directories: true)", async (_, listed) => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const members = [join(folder, "x.txt"), join(dir, "f.txt")];
      const batches = await startCollect(opts({ files: listed ? [folder, ...members] : members, directories: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      if (listed) {
        w.removeFiles(folder);
      }
      w.addFiles(folder);
      rmSync(folder, { recursive: true });
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)).sort(),
      ).toEqual(["delete d true", "delete d/x.txt false"]);
    });

    it("reports a member symlink to a folder deleted once setFiles() lists it in place of the member behind it (directories: true)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "x.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      const batches = await startCollect(opts({ files: [join(link, "x.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.setFiles([link]);
      rmSync(link);
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)),
      ).toEqual(["delete L true"]);
    });

    it("keeps watching a member inside a folder removeFiles() drops from the set (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.addFiles(join(folder, "x.txt"));
      w.removeFiles(folder);
      writeFileSync(join(dir, "other.txt"), "1");
      await step();
      writeFileSync(join(folder, "x.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update d/x.txt false"],
        removed: ["delete d/x.txt false"],
      });
    });

    it("reports only a member folder deleted once removeFiles() drops the last member inside it (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [folder, join(folder, "x.txt"), join(dir, "f.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.removeFiles(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      writeFileSync(join(dir, "f.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update f.txt false"],
        removed: ["delete d true"],
      });
    });

    it("reports a member symlink to a folder deleted once removeFiles() drops the last member behind it (directories: true)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "x.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [link, join(link, "x.txt"), join(dir, "f.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.removeFiles(join(link, "x.txt"));
      rmSync(link);
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)),
      ).toEqual(["delete L true"]);
    });

    it("reports nothing for a dangling member link removeFiles() dropped once its target appears (followSymlinks)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      symlinkSync(join(dir, "t.txt"), link);
      writeFileSync(join(dir, "m.txt"), "1");
      const batches = await startCollect(opts({ files: [link, join(dir, "m.txt")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      w.removeFiles(link);
      writeFileSync(join(dir, "t.txt"), "1");
      await w.flush();
      writeFileSync(join(dir, "m.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m.txt",
      ]);
    });

    it("reports only the members that differ when their folders are replaced by a copy, symlink members included", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f1"), "1");
      writeFileSync(join(dir, "t", "f2"), "22");
      const build = (at: string, a: string, linkSame: string, linkMoved: string) => {
        mkdirSync(join(at, "sub"), { recursive: true });
        writeFileSync(join(at, "a.txt"), a);
        symlinkSync(join(dir, "t", linkSame), join(at, "L"));
        symlinkSync(join(dir, "t", linkMoved), join(at, "sub", "M"));
      };
      build(join(dir, "r"), "1", "f1", "f1");
      build(join(dir, "copy"), "22", "f1", "f2");
      const files = ["a.txt", "L", "sub/M"].map((m) => join(dir, "r", m));
      const batches = await startCollect(opts({ files }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      renameSync(join(dir, "r"), join(dir, "old"));
      renameSync(join(dir, "copy"), join(dir, "r"));
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(join(dir, "r"), e.path))}`))
          .sort();
      };
      const replaced = await step();
      writeFileSync(join(dir, "t", "f1"), "333");
      const f1Written = await step();
      writeFileSync(join(dir, "t", "f2"), "4444");

      expect({ replaced, f1Written, f2Written: await step() }).toEqual({
        replaced: ["update a.txt", "update sub/M"],
        f1Written: ["update L"],
        f2Written: ["update sub/M"],
      });
    });

    it("only fires for members of the set", async () => {
      const dir = freshDir();
      const member = join(dir, "member.txt");
      const other = join(dir, "other.txt");
      writeFileSync(member, "m");
      writeFileSync(other, "o");

      const batches = await startCollect(opts({ files: [member] }));

      writeFileSync(other, "other-changed-longer");
      writeFileSync(member, "member-changed-longer");

      await waitFor(() => has(batches, member, "update"));
      expect(has(batches, other)).toBe(false);
    });

    it("reflects setFiles() in place without re-subscribe", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a] }));

      const w = watchers[watchers.length - 1];
      w.setFiles([b]);

      writeFileSync(a, "a-changed-longer");
      writeFileSync(b, "b-changed-longer");

      await waitFor(() => has(batches, b, "update"));
      expect(has(batches, a)).toBe(false);
      expect(w.files).toEqual([toPosix(b)]);
    });

    it("addFiles() extends the watched set", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(b);
      writeFileSync(b, "b-changed-longer");

      await waitFor(() => has(batches, b, "update"));
      expect(has(batches, b, "update")).toBe(true);
    });

    it("watches a member again once the emptied set lists it again", async () => {
      const dir = freshDir();
      const m = join(dir, "m.txt");
      writeFileSync(m, "1");
      const batches = await startCollect(opts({ files: [m] }));
      const w = watchers[watchers.length - 1];

      w.setFiles([]);
      await w.flush();
      w.setFiles([m]);
      writeFileSync(m, "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update m.txt"]);
    });

    // A member's folder is watched shallowly, so a member folder above `a/b` does not cover `deep.txt` on a backend
    // whose subscription is not recursive (inotify, kqueue, Windows).
    it("watches members at every depth and in sibling folders, not just the shallowest folder", async () => {
      const dir = freshDir();
      const files = ["top.txt", "a/b/deep.txt", "c/x.txt", "d/y.txt"].map((f) => join(dir, f));
      for (const f of files) {
        mkdirSync(join(f, ".."), { recursive: true });
        writeFileSync(f, "1");
      }
      const batches = await startCollect(opts({ files }));

      for (const f of files) {
        writeFileSync(f, "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(seenIn(dir, batches).sort()).toEqual([
        "update a/b/deep.txt",
        "update c/x.txt",
        "update d/y.txt",
        "update top.txt",
      ]);
    });

    it("does not watch a non-member sibling of a nested member", async () => {
      const dir = freshDir();
      const nested = join(dir, "a", "b");
      mkdirSync(nested, { recursive: true });
      const deep = join(nested, "deep.txt");
      const sibling = join(nested, "sibling.txt");
      writeFileSync(deep, "d");
      writeFileSync(sibling, "s");

      const batches = await startCollect(opts({ files: [deep] }));

      writeFileSync(sibling, "sibling-changed-longer");
      writeFileSync(deep, "deep-changed-longer");

      await waitFor(() => has(batches, deep, "update"));
      expect(has(batches, sibling)).toBe(false);
    });

    it("does not report the files of a folder moved in beside a member", async () => {
      const dir = freshDir();
      const holder = join(dir, "a");
      const staged = join(dir, "staged");
      mkdirSync(holder, { recursive: true });
      mkdirSync(staged, { recursive: true });
      const member = join(holder, "m.txt");
      writeFileSync(member, "m");
      writeFileSync(join(staged, "x.txt"), "x");

      const batches = await startCollect(opts({ files: [member] }));

      renameSync(staged, join(holder, "moved"));
      writeFileSync(member, "m-changed-longer");

      await waitFor(() => has(batches, member, "update"));
      expect(batches.flatMap((b) => b.events.map((e) => e.path))).toEqual([toPosix(member)]);
    });
  });

  describe(`Watcher [${label}] — paths and files together`, () => {
    /** `dir/t` a tree root holding kept.txt, also.txt, x.log and node_modules/p/i.js; `dir/o` m.txt and other.txt. */
    function layout(): string {
      const dir = freshDir();
      mkdirSync(join(dir, "t", "node_modules", "p"), { recursive: true });
      mkdirSync(join(dir, "o"));
      for (const f of ["t/kept.txt", "t/also.txt", "t/x.log", "t/node_modules/p/i.js", "o/m.txt", "o/other.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      return dir;
    }

    it("watches the trees by their rules and every listed file whatever they say, each change once, in one batch", async () => {
      const dir = layout();
      const files = ["t/also.txt", "t/node_modules/p/i.js", "o/m.txt"].map((f) => join(dir, f));
      mkdirSync(join(dir, "drop"));
      writeFileSync(join(dir, "drop", "z.txt"), "1");
      const paths = [join(dir, "t"), join(dir, "drop")];
      const batches = await startCollect(opts({ paths, files, ignore: [join(dir, "drop")], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];

      w.pause();
      for (const f of ["t/kept.txt", "t/also.txt", "t/x.log", "t/node_modules/p/i.js", "o/m.txt", "o/other.txt"]) {
        writeFileSync(join(dir, f), "22");
      }
      writeFileSync(join(dir, "drop", "z.txt"), "22");
      await w.flush();

      expect({ batches: batches.length, seen: seenIn(dir, batches).sort() }).toEqual({
        batches: 1,
        seen: ["update o/m.txt", "update t/also.txt", "update t/kept.txt", "update t/node_modules/p/i.js"],
      });
    });

    it("moves a path between a tree and the listed files as a target change: kept, added and removed", async () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p", "i.js");
      const also = join(dir, "t", "also.txt");
      const log = join(dir, "t", "x.log");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        listedRuled: await step(() => {
          w.addFiles(log);
          writeFileSync(log, "22");
        }),
        unlistedRuled: await step(() => {
          w.removeFiles(log);
          writeFileSync(log, "333");
        }),
        listedIgnored: await step(() => {
          w.addFiles(pkg);
          writeFileSync(pkg, "22");
        }),
        writtenThenListed: await step(() => {
          writeFileSync(also, "22");
          w.addFiles(also);
        }),
        unlistedStillTree: await step(() => {
          w.removeFiles(also);
          writeFileSync(also, "333");
        }),
        relisted: await step(() => {
          w.addFiles(also);
        }),
        unlisted: await step(() => {
          w.removeFiles(pkg);
          writeFileSync(pkg, "333");
        }),
        treeDropped: await step(() => {
          w.setPaths([]);
          writeFileSync(also, "4444");
          writeFileSync(join(dir, "t", "kept.txt"), "22");
        }),
        treeBack: await step(() => {
          rmSync(join(dir, "t", "kept.txt"));
          w.setPaths([join(dir, "t")]);
          writeFileSync(join(dir, "t", "kept.txt"), "1");
        }),
      }).toEqual({
        listedRuled: ["update t/x.log"],
        unlistedRuled: [],
        listedIgnored: ["update t/node_modules/p/i.js"],
        writtenThenListed: ["update t/also.txt"],
        unlistedStillTree: ["update t/also.txt"],
        relisted: [],
        unlisted: [],
        treeDropped: ["update t/also.txt"],
        treeBack: ["create t/kept.txt"],
      });
    });

    it("lists and unlists a file the tree reaches only through a link it does not follow", async () => {
      const dir = layout();
      symlinkSync(join(dir, "o"), join(dir, "t", "ln"));
      const behind = join(dir, "t", "ln", "m.txt");
      const batches = await startCollect(opts({ paths: [join(dir, "t")] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return netIn(dir, batches.splice(0));
      };

      expect({
        listed: await step(() => {
          w.addFiles(behind);
          writeFileSync(behind, "22");
        }),
        unlisted: await step(() => {
          w.removeFiles(behind);
          writeFileSync(behind, "333");
        }),
      }).toEqual({ listed: ["update t/ln/m.txt"], unlisted: [] });
    });

    it("keeps following a tree's link and a listed link through each other's refresh (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "far"));
      writeFileSync(join(dir, "far", "f.txt"), "1");
      symlinkSync(join(dir, "far"), join(dir, "t", "lnk"));
      const listed = join(dir, "t", "node_modules", "p", "l.txt");
      symlinkSync(join(dir, "o", "other.txt"), listed);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [listed], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const writeBoth = async (n: string): Promise<string[]> => {
        writeFileSync(join(dir, "far", "f.txt"), n);
        writeFileSync(join(dir, "o", "other.txt"), n);
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      const first = await writeBoth("22");
      mkdirSync(join(dir, "t", "sub")); // a structural change: the tree's links read again
      await w.flush();
      batches.splice(0);
      const afterTreeRescan = await writeBoth("333");
      w.addFiles(join(dir, "o", "m.txt")); // the listed links read again
      await w.flush();
      batches.splice(0);
      const afterListing = await writeBoth("4444");

      const both = ["update t/lnk/f.txt", "update t/node_modules/p/l.txt"];
      expect({ first, afterTreeRescan, afterListing }).toEqual({
        first: both,
        afterTreeRescan: both,
        afterListing: both,
      });
    });

    it("reports a folder moved into a tree beside a listed file's folder as its files created", async () => {
      const dir = layout();
      mkdirSync(join(dir, "away"));
      writeFileSync(join(dir, "away", "x.txt"), "1");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")] }));
      const w = watchers[watchers.length - 1];

      renameSync(join(dir, "away"), join(dir, "t", "moved"));
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["create t/moved/x.txt"]);
    });

    it("reports nothing for a listed file when its tree root widens to the folder above", async () => {
      const dir = layout();
      mkdirSync(join(dir, "t", "sub"));
      const a = join(dir, "t", "sub", "a.txt");
      writeFileSync(a, "1");
      const batches = await startCollect(opts({ paths: [join(dir, "t", "sub")], files: [a] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "t")]);
      await w.flush();
      writeFileSync(join(dir, "t", "also.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/also.txt"]);
    });

    it("follows a tree's link once its root is the folder of a listed file (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "far"));
      writeFileSync(join(dir, "far", "f.txt"), "1");
      symlinkSync(join(dir, "far"), join(dir, "o", "ln"));
      const batches = await startCollect(opts({ files: [join(dir, "o", "m.txt")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "o")]);
      await w.flush();
      writeFileSync(join(dir, "far", "f.txt"), "22");
      writeFileSync(join(dir, "o", "other.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update o/ln/f.txt", "update o/other.txt"]);
    });

    it("follows a tree's links to a listed file's folder and to a folder in it, into their subfolders (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "o", "sub"));
      writeFileSync(join(dir, "o", "sub", "x.txt"), "1");
      symlinkSync(join(dir, "o"), join(dir, "t", "ln"));
      symlinkSync(join(dir, "o", "sub"), join(dir, "t", "ln2"));
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")], followSymlinks: true }),
      );
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "o", "sub", "x.txt"), "22");
      writeFileSync(join(dir, "o", "other.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual([
        "update t/ln/other.txt",
        "update t/ln/sub/x.txt",
        "update t/ln2/x.txt",
      ]);
    });

    it("reports nothing for a listed file a tree root comes over and leaves, unchanged", async () => {
      const dir = layout();
      const files = [join(dir, "t", "also.txt"), join(dir, "t", "node_modules", "p", "i.js")];
      const batches = await startCollect(opts({ files }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "t")]);
      await w.flush();
      w.setPaths([]);
      await w.flush();
      w.setPaths([join(dir, "t")]);
      await w.flush();

      expect(seenIn(dir, batches)).toEqual([]);
    });

    it("follows a listed symlink inside a tree root that does not follow links", async () => {
      const dir = layout();
      const link = join(dir, "t", "link");
      symlinkSync(join(dir, "o", "other.txt"), link);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [link] }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "o", "other.txt"), "22");
      writeFileSync(join(dir, "t", "kept.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update t/kept.txt", "update t/link"]);
    });

    it("reports a listed file and a listed link made in a tree after start, whatever its rules, the link followed", async () => {
      const dir = layout();
      const [log, link] = [join(dir, "t", "new.log"), join(dir, "t", "link")];
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [log, link], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        made: await step(() => {
          writeFileSync(log, "1");
          symlinkSync(join(dir, "o", "other.txt"), link);
        }),
        written: await step(() => {
          writeFileSync(log, "22");
          writeFileSync(join(dir, "o", "other.txt"), "22");
        }),
      }).toEqual({ made: ["create t/link", "create t/new.log"], written: ["update t/link", "update t/new.log"] });
    });

    it("reports folders in the trees but none in a listed file's folder (directories: true)", async () => {
      const dir = layout();
      const sub = join(dir, "t", "sub");
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        made: await step(() => {
          mkdirSync(sub);
          writeFileSync(join(sub, "a.txt"), "1");
          mkdirSync(join(dir, "o", "d"));
        }),
        removed: await step(() => {
          rmSync(sub, { recursive: true });
          rmSync(join(dir, "o", "d"), { recursive: true });
        }),
      }).toEqual({
        made: ["create t/sub/", "create t/sub/a.txt"],
        removed: ["delete t/sub/", "delete t/sub/a.txt"],
      });
    });

    it("reports a listed file outside the trees through its folder's removal and return", async () => {
      const dir = layout();
      const m = join(dir, "o", "m.txt");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [m] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        removed: await step(() => rmSync(join(dir, "o"), { recursive: true })),
        recreated: await step(() => {
          mkdirSync(join(dir, "o"));
          writeFileSync(m, "1");
        }),
        written: await step(() => {
          writeFileSync(m, "22");
          writeFileSync(join(dir, "t", "kept.txt"), "22");
        }),
      }).toEqual({
        removed: ["delete o/m.txt"],
        recreated: ["create o/m.txt"],
        written: ["update o/m.txt", "update t/kept.txt"],
      });
    });

    it("reports only the listed file of a folder the rules ignore when that folder is removed and made again", async () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(pkg, "i.js")] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        removed: await step(() => rmSync(pkg, { recursive: true })),
        recreated: await step(() => {
          mkdirSync(pkg);
          writeFileSync(join(pkg, "i.js"), "1");
          writeFileSync(join(pkg, "j.js"), "1");
        }),
      }).toEqual({ removed: ["delete t/node_modules/p/i.js"], recreated: ["create t/node_modules/p/i.js"] });
    });

    it("reports only the listed file of a dropped tree, with no private temp folder for barriers (fsevents: a full rescan per flush)", async () => {
      const dir = layout();
      const before = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, "o", "m.txt"); // a file: no barrier folder can be made, so each flush() rescans
      let batches: WatchBatch[];
      try {
        batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(dir, "t", "also.txt")] }));
      } finally {
        if (before === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = before;
        }
      }
      const w = watchers[watchers.length - 1];

      w.setPaths([]);
      await w.flush();
      writeFileSync(join(dir, "t", "also.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/also.txt"]);
    });

    it.each(["inside", "outside"])(
      "reports nothing for unlisted files behind a link the tree does not follow named as its target, %s the tree",
      async (where) => {
        const dir = freshDir();
        const store = join(dir, where === "inside" ? "t" : "o", "store");
        const links = join(dir, "t", "links");
        mkdirSync(links, { recursive: true });
        for (const name of ["foo", "bar"]) {
          mkdirSync(join(store, name), { recursive: true });
          writeFileSync(join(store, name, "m.txt"), "1");
          symlinkSync(join(store, name), join(links, name), "dir");
        }
        const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(links, "foo", "m.txt")] }));
        const w = watchers[watchers.length - 1];

        writeFileSync(join(store, "foo", "new.txt"), "1");
        writeFileSync(join(store, "bar", "new.txt"), "1");
        writeFileSync(join(store, "foo", "m.txt"), "22");
        await w.flush();

        const listed = "update t/links/foo/m.txt";
        const own = ["create t/store/bar/new.txt", "create t/store/foo/new.txt", listed, "update t/store/foo/m.txt"];
        expect(netIn(dir, batches)).toEqual(where === "inside" ? own : [listed]);
      },
    );

    it("reports nothing for unlisted files made in a listed file's folder, in ignored ground, behind a link the tree does not follow or outside the trees", async () => {
      const dir = layout();
      mkdirSync(join(dir, "q"));
      writeFileSync(join(dir, "q", "m.txt"), "1");
      writeFileSync(join(dir, "q", "other.txt"), "1");
      symlinkSync(join(dir, "q"), join(dir, "t", "ln"));
      const files = [
        join(dir, "t", "node_modules", "p", "i.js"),
        join(dir, "o", "m.txt"),
        join(dir, "t", "ln", "m.txt"),
      ];
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "t", "node_modules", "p", "j.js"), "1");
      mkdirSync(join(dir, "o", "sub"));
      writeFileSync(join(dir, "o", "sub", "z.txt"), "1");
      writeFileSync(join(dir, "o", "new.txt"), "1");
      writeFileSync(join(dir, "q", "other.txt"), "22");
      writeFileSync(join(dir, "q", "new.txt"), "1");
      writeFileSync(join(dir, "t", "kept.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/kept.txt"]);
    });

    it("reports a link not followed that is a listed file's folder as the tree's file: re-pointed, touched, removed", async () => {
      const dir = layout();
      for (const [q, text] of [
        ["q", "1"],
        ["q2", "22"],
      ]) {
        mkdirSync(join(dir, q));
        writeFileSync(join(dir, q, "m.txt"), text);
      }
      const ln = join(dir, "t", "ln");
      symlinkSync(join(dir, "q"), ln);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(ln, "m.txt")] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };
      await step(); // FSEvents may report the setup's link late

      lutimesSync(ln, new Date(2001, 0, 1), new Date(2001, 0, 1));
      await step(); // FSEvents may carry the link's create in this touch's event
      lutimesSync(ln, new Date(2002, 0, 1), new Date(2002, 0, 1)); // may carry it too: both must report alike
      const touched = await step();
      w.pause(); // the two steps delivered as one
      rmSync(ln);
      symlinkSync(join(dir, "q2"), ln);
      const repointed = await step();
      w.resume();
      rmSync(ln);

      expect({ touched, repointed, removed: await step() }).toEqual({
        touched: w.backend === "kqueue" ? [] : ["update t/ln"], // kqueue's one node at the path follows the link
        repointed: ["update t/ln", "update t/ln/m.txt"],
        removed: ["delete t/ln", "delete t/ln/m.txt"],
      });
    });

    it("watches a file given as a path in a listed file's folder, and nothing else there", async () => {
      const dir = layout();
      const [other, m] = [join(dir, "o", "other.txt"), join(dir, "o", "m.txt")];
      const batches = await startCollect(opts({ paths: [join(dir, "t"), other], files: [m] }));
      const w = watchers[watchers.length - 1];

      writeFileSync(other, "22");
      writeFileSync(m, "22");
      writeFileSync(join(dir, "o", "new.txt"), "1");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update o/m.txt", "update o/other.txt"]);
    });

    it("reports a listed file the rules leave out as the tree's own files when a folder above it is removed and made again", async () => {
      const dir = layout();
      const deep = join(dir, "t", "sub", "deep");
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "x.log"), "1");
      writeFileSync(join(deep, "kept.txt"), "1");
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(deep, "x.log")], ignoreRules: ["*.log"] }),
      );
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "t", "sub"), { recursive: true });
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "x.log"), "22");
      writeFileSync(join(deep, "kept.txt"), "22");
      await w.flush();

      const seen = seenIn(dir, batches);
      const types = (rel: string): string[] => seen.filter((e) => e.endsWith(` ${rel}`)).map((e) => e.split(" ")[0]);
      expect(types("t/sub/deep/kept.txt")).not.toEqual([]);
      expect(types("t/sub/deep/x.log")).toEqual(types("t/sub/deep/kept.txt"));
    });

    it("isIgnored() leaves a listed file in whatever the trees' rules say", () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p", "i.js");
      const w = new Watcher(opts({ paths: [join(dir, "t")], files: [pkg] }));
      watchers.push(w);

      expect({
        listed: w.isIgnored(pkg),
        sibling: w.isIgnored(join(dir, "t", "node_modules", "p", "j.js")),
        kept: w.isIgnored(join(dir, "t", "kept.txt")),
      }).toEqual({ listed: false, sibling: true, kept: false });
    });
  });
}
