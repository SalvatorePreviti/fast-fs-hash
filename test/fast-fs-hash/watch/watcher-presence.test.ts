import { existsSync, lutimesSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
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
  rawOf,
  collect,
  startCollect,
  has,
  seenIn,
  netIn,
  backendKit,
  useWatchFolders,
} from "./_watcher-kit";

useWatchFolders();

/** Blocks this thread, the loop with it. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

for (const backend of WATCH_BACKENDS) {
  const { label, opts: fast, SCANS_BESIDE_JS, EVENTS_ON_LOOP, aMomentLater } = backendKit(backend);
  /** Polling scans at a flush() alone: one of its own, under way while a row renames twice, tells the state between. */
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => fast({ pollIntervalMs: 60_000, ...extra });

  describe(`Watcher [${label}] — root presence`, () => {
    /** The events since the last call, spliced off as one step's, `type path` relative to `base`, sorted. */
    const stepper = (batches: WatchBatch[], base: string) => (): string[] =>
      netIn(base, batches.splice(0)).map((e) => (e.endsWith("/") ? e.slice(0, -1) : e));

    it.each([
      { directories: true, removing: "p", folder: ["delete p/root"], back: ["create p/root"] },
      { directories: false, removing: "p", folder: [], back: [] },
      { directories: true, removing: "p/root", folder: ["delete p/root"], back: ["create p/root"] },
      { directories: false, removing: "p/root", folder: [], back: [] },
    ])(
      "reports a root removed by removing $removing once, and watches it again once recreated (directories: $directories)",
      async (c) => {
        const base = freshDir();
        const root = join(base, "p", "root");
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: root, directories: c.directories }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        rmSync(join(base, c.removing), { recursive: true });
        await w.flush();
        await w.flush();
        const removed = step();
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        await w.flush();
        const recreated = step();
        writeFileSync(join(root, "b.txt"), "22");
        await w.flush();

        // The batches as delivered name the cause at a load failure: under load the last write was once unreported.
        expect({ removed, recreated, written: step() }, JSON.stringify(rawOf(batches))).toEqual({
          removed: [...c.folder, "delete p/root/a.txt"],
          recreated: [...c.back, "create p/root/b.txt"],
          written: ["update p/root/b.txt"],
        });
      },
    );

    it.each([
      {
        directories: true,
        toFile: ["create r", "delete r/", "delete r/a.txt"],
        toFileRoot: ["delete r/", "create r"],
        toFolder: ["create r/", "create r/b.txt", "delete r"],
        toFolderRoot: ["delete r", "create r/"],
      },
      {
        directories: false,
        toFile: ["create r", "delete r/a.txt"],
        toFileRoot: ["create r"],
        toFolder: ["create r/b.txt", "delete r"],
        toFolderRoot: ["delete r"],
      },
    ])(
      "reports a root folder replaced by a file and back once each, the old kind's delete first (directories: $directories)",
      async ({ directories, ...expected }) => {
        const base = freshDir();
        const root = join(base, "r");
        mkdirSync(root);
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: root, directories }));
        const w = watchers[watchers.length - 1];
        const aboutRoot = (events: string[]) => events.filter((e) => / r\/?$/.test(e));

        rmSync(root, { recursive: true });
        writeFileSync(root, "file");
        await w.flush();
        const toFile = seenIn(base, batches.splice(0));
        rmSync(root);
        mkdirSync(root);
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        const toFolder = seenIn(base, batches.splice(0));
        await w.flush();

        expect({
          toFile: [...toFile].sort(),
          toFileRoot: aboutRoot(toFile),
          toFolder: [...toFolder].sort(),
          toFolderRoot: aboutRoot(toFolder),
          after: seenIn(base, batches),
        }).toEqual({ ...expected, after: [] });
      },
    );

    it.each([
      {
        name: "made nested",
        before: ["a/b"],
        after: ["a", "a/b"],
        change: (b: string) => rmSync(b, { recursive: true }),
        expected: ["delete a/b/", "delete a/b/x.txt"],
      },
      {
        name: "made top",
        before: ["a", "a/b"],
        after: ["a/b"],
        change: (b: string) => {
          rmSync(b, { recursive: true });
          writeFileSync(b, "f");
        },
        expected: ["create a/b", "delete a/b/", "delete a/b/x.txt"],
      },
    ])("reports a root folder's change made just before setPaths() leaves it $name once", async (c) => {
      const base = freshDir();
      const b = join(base, "a", "b");
      mkdirSync(b, { recursive: true });
      writeFileSync(join(b, "x.txt"), "1");
      const batches = await startCollect(opts({ paths: c.before.map((p) => join(base, p)), directories: true }));
      const w = watchers[watchers.length - 1];

      c.change(b);
      w.setPaths(c.after.map((p) => join(base, p)));
      await w.flush();
      await w.flush();

      expect(seenIn(base, batches).sort()).toEqual(c.expected);
    });

    it.each(
      [
        {
          name: "its folder moved, a link left at its path",
          root: "P",
          setup: (base: string) => mkdirSync(join(base, "P")),
          move: (base: string) => {
            renameSync(join(base, "P"), join(base, "P2"));
            symlinkSync(join(base, "P2"), join(base, "P"));
          },
        },
        {
          name: "a link root's target renamed and the link re-pointed",
          swapsLink: true,
          root: "P",
          setup: (base: string) => {
            mkdirSync(join(base, "T"));
            symlinkSync(join(base, "T"), join(base, "P"));
          },
          move: (base: string) => {
            renameSync(join(base, "T"), join(base, "T2"));
            symlinkSync(join(base, "T2"), join(base, "P.tmp"));
            renameSync(join(base, "P.tmp"), join(base, "P"));
          },
        },
        {
          name: "a folder above it moved, a link left at its path",
          root: "A/P",
          setup: (base: string) => mkdirSync(join(base, "A", "P"), { recursive: true }),
          move: (base: string) => {
            renameSync(join(base, "A"), join(base, "B"));
            symlinkSync(join(base, "B"), join(base, "A"));
          },
        },
        {
          name: "a folder between it and another root moved, a link left at its path",
          root: "O/A/P",
          outer: "O",
          setup: (base: string) => mkdirSync(join(base, "O", "A", "P"), { recursive: true }),
          move: (base: string) => {
            renameSync(join(base, "O", "A"), join(base, "O", "B"));
            symlinkSync(join(base, "O", "B"), join(base, "O", "A"));
          },
        },
        {
          name: "an ignored folder between it and another root moved, a link left at its path",
          root: "O/A/P",
          outer: "O",
          ignore: ["A"],
          setup: (base: string) => mkdirSync(join(base, "O", "A", "P"), { recursive: true }),
          move: (base: string) => {
            renameSync(join(base, "O", "A"), join(base, "O", "B"));
            symlinkSync(join(base, "O", "B"), join(base, "O", "A"));
          },
        },
        {
          name: "a folder above it renamed by case alone",
          caseOnly: true,
          root: "A/P",
          setup: (base: string) => mkdirSync(join(base, "A", "P"), { recursive: true }),
          move: (base: string) => renameSync(join(base, "A"), join(base, "a")),
        },
        {
          name: "a folder between it and another root renamed by case alone",
          caseOnly: true,
          root: "O/A/P",
          outer: "O",
          setup: (base: string) => {
            mkdirSync(join(base, "O", "A", "P"), { recursive: true });
            writeFileSync(join(base, "O", "A", "b.txt"), "1");
          },
          move: (base: string) => renameSync(join(base, "O", "A"), join(base, "O", "a")),
          // what no root below holds is told under both spellings, as a folder listing tells it
          outerMoved: ["create a/b.txt", "delete A/b.txt"],
        },
        {
          name: "a link above it re-pointed to the moved folder",
          swapsLink: true,
          root: "A/P",
          setup: (base: string) => {
            mkdirSync(join(base, "X", "P"), { recursive: true });
            symlinkSync(join(base, "X"), join(base, "A"));
          },
          move: (base: string) => {
            renameSync(join(base, "X"), join(base, "Y"));
            symlinkSync(join(base, "Y"), join(base, "A.tmp"));
            renameSync(join(base, "A.tmp"), join(base, "A"));
          },
        },
      ]
        .filter((c) => !(c.swapsLink && WINDOWS) && !(c.caseOnly && !CASE_INSENSITIVE))
        .flatMap((c) => [
          { ...c, mode: "paths", checked: "at once" },
          { ...c, mode: "files", checked: "at once" },
          { ...c, mode: "paths", checked: "once its events are handled" },
          { ...c, mode: "files", checked: "once its events are handled" },
        ]),
    )(
      "keeps reporting the writes in a $mode watcher whose folder's real path moved while its path reaches it: $name, checked $checked",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, c.root);
        writeFileSync(join(root, "a.txt"), "1");
        const outer = c.outer === undefined ? [] : [join(base, c.outer)];
        outer.forEach((dir) => writeFileSync(join(dir, "x.txt"), "1"));
        const batches = await startCollect(
          opts(
            c.mode === "files"
              ? { files: [join(root, "a.txt"), ...outer.map((dir) => join(dir, "x.txt"))] }
              : { paths: [root, ...outer], ignore: c.ignore },
          ),
        );
        const w = watchers[watchers.length - 1];
        /** What the root's path names: an outer tree tells of the link and of the moved folder too. */
        const seen = (taken = batches.splice(0)) => seenIn(root, taken).filter((e) => !e.includes(" .."));

        c.move(base);
        if (c.checked !== "at once") {
          await aMomentLater();
        }
        await w.flush();
        await w.flush();
        const taken = batches.splice(0);
        const moved = seen(taken);
        if (c.outerMoved !== undefined) {
          const outerMoved = seenIn(outer[0], taken).filter((e) => e.endsWith("b.txt"));
          expect(outerMoved.sort()).toEqual(c.mode === "paths" ? c.outerMoved : []);
        }
        writeFileSync(join(root, "a.txt"), "22");
        writeFileSync(join(root, "new.txt"), "1");
        await w.flush();
        const written = seen().sort();
        await w.flush(); // a write one flush late shows here; one never reported shows nowhere

        // The move leaves the root's path dangling for a moment: a scan on its own thread landing there sees a.txt
        // gone, then back (one batch merges the pair into an update). The move's own events never report it.
        expect(SCANS_BESIDE_JS ? [[], ["delete a.txt", "create a.txt"], ["update a.txt"]] : [[]]).toContainEqual(moved);
        expect({ written, late: seen() }).toEqual({
          written: c.mode === "files" ? ["update a.txt"] : ["create new.txt", "update a.txt"],
          late: [],
        });
      },
    );

    // The files row and the removal row pass with a renamed root left to the root check too (the presence rewalk and
    // check reach them): they pin the same outcome on that route.
    it.each(
      [
        { name: "over its empty folder", mode: "paths", overEmpty: true },
        { name: "over its empty folder, links followed", mode: "paths", overEmpty: true, followSymlinks: true },
        { name: "over its empty folder", mode: "files", overEmpty: true },
        { name: "once its removal was reported", mode: "paths", overEmpty: false },
      ].filter((c) => !(c.overEmpty && WINDOWS)),
    )(
      "reports the files of a folder renamed onto a $mode watcher's root $name, and their later writes as updates",
      async (c) => {
        const base = freshDir();
        const root = join(base, "P");
        mkdirSync(root);
        if (!c.overEmpty) {
          writeFileSync(join(root, "a.txt"), "1");
        }
        mkdirSync(join(base, "N"));
        writeFileSync(join(base, "N", "b.txt"), "1");
        const batches = await startCollect(
          opts(
            c.mode === "files"
              ? { files: [join(root, "b.txt")] }
              : { paths: [root], followSymlinks: c.followSymlinks === true },
          ),
        );
        const w = watchers[watchers.length - 1];

        if (!c.overEmpty) {
          rmSync(root, { recursive: true });
          await w.flush();
        }
        const removed = seenIn(root, batches.splice(0));
        renameSync(join(base, "N"), root);
        await w.flush();
        const renamed = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "b.txt"), "22");
        await w.flush();

        expect({ removed, renamed, written: seenIn(root, batches) }).toEqual({
          removed: c.overEmpty ? [] : ["delete a.txt"],
          renamed: ["create b.txt"],
          written: ["update b.txt"],
        });
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "reports nothing from the rename's own events for a %s watcher's root whose folder is renamed and its path linked to it a moment later",
      async (mode) => {
        const base = freshDir();
        mkdirSync(join(base, "T"));
        symlinkSync(join(base, "T"), join(base, "P"));
        const root = join(base, "P");
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        renameSync(join(base, "T"), join(base, "T2"));
        await aMomentLater(); // the rename's own events handled while the path dangles
        symlinkSync(join(base, "T2"), join(base, "P.tmp"));
        renameSync(join(base, "P.tmp"), join(base, "P"));
        await w.flush();
        const moved = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the dangling path: a.txt gone, then back (merged into an update in one batch).
        expect(SCANS_BESIDE_JS ? [[], ["delete a.txt", "create a.txt"], ["update a.txt"]] : [[]]).toContainEqual(moved);
        expect(seenIn(root, batches)).toEqual(["update a.txt"]);
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "keeps a %s watcher's file whose times are set unchanged while its link root is made again a moment later",
      async (mode) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        writeFileSync(join(target, "a.txt"), "1");
        utimesSync(join(target, "a.txt"), 1e9, 1e9); // whole seconds: set again below, exactly
        symlinkSync(target, root);
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        utimesSync(join(target, "a.txt"), 1e9, 1e9);
        rmSync(root);
        await aMomentLater(); // the touch's event handled while the root dangles
        symlinkSync(target, root);
        await w.flush();
        const relinked = netIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the dangling root: a.txt gone, then back. Both steps and the batches as
        // delivered print at a failure: under load the collected batches once held a.txt's delete, not its create.
        const outcome = { relinked, written: seenIn(root, batches) };
        expect(
          (SCANS_BESIDE_JS ? [[], ["create a.txt", "delete a.txt"], ["update a.txt"]] : [[]]).map((r) => ({
            relinked: r,
            written: ["update a.txt"],
          })),
          JSON.stringify(rawOf(batches)),
        ).toContainEqual(outcome);
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "reports a file of a %s watcher deleted while its link root dangles, once the root is made again unchanged",
      async (mode) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        writeFileSync(join(target, "a.txt"), "1");
        writeFileSync(join(target, "b.txt"), "2");
        symlinkSync(target, root);
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt"), join(root, "b.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        rmSync(join(target, "a.txt"));
        rmSync(root);
        await aMomentLater(); // the removal's event handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["delete a.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports a file changed in a nested root moved away and back as an update, the unchanged ones not at all",
      async () => {
        const base = freshDir();
        const root = join(base, "P");
        const nested = join(root, "c");
        const away = join(base, "X");
        mkdirSync(nested, { recursive: true });
        writeFileSync(join(nested, "x.txt"), "1");
        writeFileSync(join(nested, "y.txt"), "2");
        const batches = await startCollect(opts({ paths: [root, nested] }));
        const w = watchers[watchers.length - 1];

        renameSync(nested, away);
        await aMomentLater(); // the move's events handled while the nested root is away
        writeFileSync(join(away, "x.txt"), "11");
        renameSync(away, nested);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["update c/x.txt"]);
      },
    );

    it.skipIf(WINDOWS).each([false, true])(
      "reports a folder renamed inside a link root while the root dangles, once the root is made again unchanged (followSymlinks: %s)",
      async (followSymlinks) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(join(target, "d"), { recursive: true });
        writeFileSync(join(target, "d", "x.txt"), "1");
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root], followSymlinks }));
        const w = watchers[watchers.length - 1];

        renameSync(join(target, "d"), join(target, "e"));
        rmSync(root);
        await aMomentLater(); // the rename's events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches).sort()).toEqual(["create e/x.txt", "delete d/x.txt"]);
      },
    );

    // The fsevents backend reads on its own queue, held here between two reads of one batch (FAST_FS_HASH_TEST_HOLD); a
    // loop backend reads between JS's calls, so nothing JS does comes between two.
    it.runIf(backend === "default" && process.platform === "darwin").each([
      { what: "folder", from: "d", gone: "d/x.txt", made: "e/x.txt", root: "h/P", away: "its link removed" },
      { what: "file", from: "a.txt", gone: "a.txt", made: "e", root: "h/P", away: "its link removed" },
      { what: "folder", from: "d", gone: "d/x.txt", made: "e/x.txt", root: "h/P/r", away: "a link above it removed" },
      { what: "folder", from: "d", gone: "d/x.txt", made: "e/x.txt", root: "h/P", away: "its link's folder renamed" },
      {
        what: "folder",
        from: "d",
        gone: "d/x.txt",
        made: "e/x.txt",
        root: "h/P",
        away: "its link's folder, a file made there once back, renamed",
      },
      {
        what: "folder",
        from: "d",
        gone: "d/x.txt",
        made: "e/x.txt",
        root: "h/P",
        away: "its link, a root check waiting on the reads, removed",
      },
    ])(
      "reports both names of a $what renamed in a link root, $away after the first name's read and back unchanged after the second's",
      async (c) => {
        const base = freshDir();
        const target = join(base, "T");
        const folder = join(base, "h");
        const link = join(folder, "P");
        const root = join(base, c.root);
        const real = join(target, c.root.slice(4));
        mkdirSync(join(real, "d"), { recursive: true });
        mkdirSync(folder);
        writeFileSync(join(real, "d", "x.txt"), "1");
        writeFileSync(join(real, "a.txt"), "1");
        symlinkSync(target, link);
        const hold = join(freshDir(), "hold-");
        const [first, second] = [`${hold}${c.from}`, `${hold}e`];
        process.env.FAST_FS_HASH_TEST_HOLD = hold;
        let batches: WatchBatch[];
        try {
          batches = await startCollect(opts({ paths: [root] }));
        } finally {
          delete process.env.FAST_FS_HASH_TEST_HOLD;
        }
        const w = watchers[watchers.length - 1];
        const moves = c.away.endsWith("renamed");
        let checked: Promise<unknown> | undefined;

        writeFileSync(first, "");
        writeFileSync(second, "");
        renameSync(join(real, c.from), join(real, "e"));
        try {
          await waitFor(() => existsSync(`${first}.held`)); // the old name read, the root there
          if (c.away.includes("a root check")) {
            checked = w.flush();
          }
          if (moves) {
            renameSync(folder, `${folder}2`);
          } else {
            rmSync(link);
          }
          rmSync(`${first}.held`);
          // The new name read as gone too. This thread stays blocked: no other root check until the root is back.
          for (let waited = 0; !existsSync(`${second}.held`); ++waited) {
            expect(waited, "the new name was not read as gone").toBeLessThan(3000);
            pause(1);
          }
          if (checked) {
            rmSync(`${second}.held`);
            pause(50); // the check waiting on the reads meets the root away
          }
          if (moves) {
            renameSync(`${folder}2`, folder);
          } else {
            symlinkSync(target, link);
          }
          if (c.away.includes("a file made")) {
            writeFileSync(join(folder, "beside.txt"), "1");
          }
        } finally {
          for (const file of [first, second]) {
            rmSync(file, { force: true });
            rmSync(`${file}.held`, { force: true });
          }
        }
        await checked;
        await w.flush();

        expect(netIn(root, batches), JSON.stringify(rawOf(batches))).toEqual([`create ${c.made}`, `delete ${c.gone}`]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports the files of a folder moved into a link root's target while the root dangles, once the root is made again unchanged",
      async () => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        mkdirSync(join(base, "O", "f"), { recursive: true });
        writeFileSync(join(base, "O", "f", "a.txt"), "1");
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root] }));
        const w = watchers[watchers.length - 1];

        rmSync(root);
        renameSync(join(base, "O", "f"), join(target, "f"));
        await aMomentLater(); // the move's events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["create f/a.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports a file made in a link root's target while the root dangles, once the root is made again unchanged",
      async () => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(join(target, "d"), { recursive: true });
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root] }));
        const w = watchers[watchers.length - 1];

        rmSync(root);
        writeFileSync(join(target, "n.txt"), "1");
        writeFileSync(join(target, "d", "m.txt"), "2");
        await aMomentLater(); // the writes' events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches).sort()).toEqual(["create d/m.txt", "create n.txt"]);
      },
    );

    it("reports a change to a file watched by its path once it is no longer also a listed file", async () => {
      const dir = freshDir();
      const file = join(dir, "a.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: [file], files: [file] }));
      const w = watchers[watchers.length - 1];

      w.removeFiles(file);
      await w.flush();
      writeFileSync(file, "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update a.txt"]);
    });

    it.each(
      [
        {
          name: "moved, a link left at its path",
          setup: (base: string) => mkdirSync(join(base, "P")),
          move: (base: string) => {
            renameSync(join(base, "P"), join(base, "P2"));
            symlinkSync(join(base, "P2"), join(base, "P"));
          },
        },
        {
          name: "a link root's target renamed, the link re-pointed",
          swapsLink: true,
          setup: (base: string) => {
            mkdirSync(join(base, "T"));
            symlinkSync(join(base, "T"), join(base, "P"));
          },
          move: (base: string) => {
            renameSync(join(base, "T"), join(base, "T2"));
            symlinkSync(join(base, "T2"), join(base, "P.tmp"));
            renameSync(join(base, "P.tmp"), join(base, "P"));
          },
        },
      ].filter((c) => !(c.swapsLink && WINDOWS)),
    )(
      "delivers the writes in a root whose own folder was renamed, its path still reaching it, without a flush(): $name",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, "P");
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(fast({ paths: [root], alwaysStat: true }));
        const a = toPosix(join(root, "a.txt"));

        c.move(base);
        writeFileSync(join(root, "a.txt"), "22");
        await waitFor(() => batches.some((b) => b.events.some((e) => e.path === a && e.size === 2)));
        writeFileSync(join(root, "new.txt"), "1");
        await waitFor(() => has(batches, join(root, "new.txt"), "create"));

        // The move leaves the root's path dangling for a moment: a scan on its own thread landing there sees a.txt
        // gone, then back (as it was, or already rewritten). The move's own events never report it.
        expect(
          SCANS_BESIDE_JS
            ? [
                ["create new.txt", "update a.txt"],
                ["create a.txt", "create new.txt", "delete a.txt"],
              ]
            : [["create new.txt", "update a.txt"]],
        ).toContainEqual(netIn(root, batches));
      },
    );

    it.skipIf(WINDOWS).each([
      { name: "a root inside another root", paths: ["outer", "outer/L"], followSymlinks: false },
      { name: "followed in a root", paths: ["outer"], followSymlinks: true },
    ])(
      "reports a symlink to a folder, $name, touched, re-pointed or made again by its files alone (directories: true)",
      async (c) => {
        const base = freshDir();
        const outer = join(base, "outer");
        const link = join(outer, "L");
        for (const t of ["t1", "t2"]) {
          mkdirSync(join(base, t));
          writeFileSync(join(base, t, `${t}.txt`), "1");
        }
        mkdirSync(outer);
        symlinkSync(join(base, "t1"), link);
        const batches = await startCollect(
          opts({ paths: c.paths.map((p) => join(base, p)), followSymlinks: c.followSymlinks, directories: true }),
        );
        const w = watchers[watchers.length - 1];

        lutimesSync(link, new Date(), new Date());
        await w.flush();
        const touched = netIn(base, batches.splice(0));
        symlinkSync(join(base, "t2"), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
        await w.flush();
        await w.flush();
        const repointed = netIn(base, batches.splice(0));
        rmSync(link);
        symlinkSync(join(base, "t1"), link);
        await w.flush();
        await w.flush();

        // A backend reading beside JS may see the link gone between rmSync and symlinkSync: its delete, then its
        // create.
        const relinked = ["create outer/L/t1.txt", "delete outer/L/t2.txt"];
        expect({ touched, repointed }).toEqual({
          touched: [],
          repointed: ["create outer/L/t2.txt", "delete outer/L/t1.txt"],
        });
        expect(
          EVENTS_ON_LOOP ? [relinked] : [relinked, ["create outer/L/", ...relinked, "delete outer/L/"].sort()],
        ).toContainEqual(netIn(base, batches));
      },
    );

    it.skipIf(WINDOWS).each([
      {
        name: "a file",
        target: "f.txt",
        away: ["create outer/L", "delete outer/L/t1.txt"],
        back: ["create outer/L/t1.txt", "delete outer/L"],
      },
      { name: "nothing", target: "missing", away: ["delete outer/L/t1.txt"], back: ["create outer/L/t1.txt"] },
    ])("reports a followed symlink to a folder re-pointed to $name and back by its files", async (c) => {
      const base = freshDir();
      const outer = join(base, "outer");
      const link = join(outer, "L");
      mkdirSync(join(base, "t1"));
      writeFileSync(join(base, "t1", "t1.txt"), "1");
      writeFileSync(join(base, "f.txt"), "1");
      mkdirSync(outer);
      symlinkSync(join(base, "t1"), link);
      const batches = await startCollect(opts({ paths: [outer], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const repoint = async (target: string) => {
        symlinkSync(join(base, target), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
        await w.flush();
        await w.flush();
        return netIn(base, batches.splice(0));
      };

      expect({ away: await repoint(c.target), back: await repoint("t1") }).toEqual({ away: c.away, back: c.back });
    });

    it.skipIf(WINDOWS)(
      "reports a folder renamed over an empty folder by its files, and keeps watching it",
      async () => {
        const outer = freshDir();
        mkdirSync(join(outer, "a"));
        writeFileSync(join(outer, "a", "x.txt"), "1");
        mkdirSync(join(outer, "e"));
        const batches = await startCollect(opts({ paths: [outer] }));
        const w = watchers[watchers.length - 1];

        renameSync(join(outer, "a"), join(outer, "e"));
        await w.flush();
        await w.flush();
        const moved = seenIn(outer, batches.splice(0)).sort();
        writeFileSync(join(outer, "e", "y.txt"), "1");
        await w.flush();

        expect({ moved, written: seenIn(outer, batches) }).toEqual({
          moved: ["create e/x.txt", "delete a/x.txt"],
          written: ["create e/y.txt"],
        });
      },
    );

    it("reports a file created in a root and then listed as a root itself as created", async () => {
      const base = freshDir();
      const a = join(base, "a");
      mkdirSync(a);
      const batches = await startCollect(opts({ paths: a }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(a, "f.txt"), "1");
      w.setPaths([a, join(a, "f.txt")]);
      await w.flush();

      expect(seenIn(base, batches)).toEqual(["create a/f.txt"]);
    });

    it("watches a symlink root removed and recreated pointing elsewhere, under its own path", async () => {
      const base = freshDir();
      const t1 = join(base, "t1");
      const t2 = join(base, "t2");
      const root = join(base, "root");
      mkdirSync(t1);
      mkdirSync(t2);
      writeFileSync(join(t1, "a.txt"), "1");
      writeFileSync(join(t2, "b.txt"), "1");
      symlinkSync(t1, root);
      const batches = await startCollect(opts({ paths: root, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(root);
      await w.flush();
      const removed = step();
      symlinkSync(t2, root);
      await w.flush();
      const recreated = step();
      writeFileSync(join(t2, "b.txt"), "22");
      await w.flush();

      expect({ removed, recreated, written: step() }).toEqual({
        removed: ["delete root", "delete root/a.txt"],
        recreated: ["create root", "create root/b.txt"],
        written: ["update root/b.txt"],
      });
    });

    it("watches a root moved away and recreated before the next flush, reporting only its files", async () => {
      const base = freshDir();
      const root = join(base, "root");
      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(root, join(base, "away"));
      mkdirSync(root);
      writeFileSync(join(root, "c.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(root, "c.txt"), "22");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: ["create root/c.txt", "delete root/a.txt"],
        written: ["update root/c.txt"],
      });
    });

    it("watches a root and the roots inside it again once the outer one is moved away and recreated, the other roots kept", async () => {
      const base = freshDir();
      const outer = join(base, "outer");
      const inner = join(outer, "in"); // reached by outer's walk
      const own = join(outer, "skip", "own"); // under a folder outer's walk ignores: a walk of its own
      const other = join(base, "other");
      const make = () => {
        mkdirSync(inner, { recursive: true });
        mkdirSync(own, { recursive: true });
      };
      make();
      mkdirSync(other);
      writeFileSync(join(outer, "a.txt"), "1");
      writeFileSync(join(inner, "i.txt"), "1");
      writeFileSync(join(own, "s.txt"), "1");
      writeFileSync(join(other, "o.txt"), "1");
      const batches = await startCollect(opts({ paths: [outer, inner, own, other], ignore: ["skip"] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(outer, join(base, "away"));
      make();
      writeFileSync(join(inner, "j.txt"), "1");
      writeFileSync(join(own, "t.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(inner, "j.txt"), "22");
      writeFileSync(join(own, "t.txt"), "22");
      writeFileSync(join(outer, "b.txt"), "1");
      writeFileSync(join(other, "o.txt"), "22");
      writeFileSync(join(base, "away", "in", "i.txt"), "22");
      writeFileSync(join(base, "away", "skip", "own", "s.txt"), "22");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: [
          "create outer/in/j.txt",
          "create outer/skip/own/t.txt",
          "delete outer/a.txt",
          "delete outer/in/i.txt",
          "delete outer/skip/own/s.txt",
        ],
        written: ["create outer/b.txt", "update other/o.txt", "update outer/in/j.txt", "update outer/skip/own/t.txt"],
      });
    });

    it("watches a root again once its parent is moved away and recreated with it", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(join(base, "p"), join(base, "p-old"));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "g.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(root, "g.txt"), "22");
      writeFileSync(join(root, "n.txt"), "1");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: ["create p/root/g.txt", "delete p/root/f.txt"],
        written: ["create p/root/n.txt", "update p/root/g.txt"],
      });
    });

    it.each([
      { name: "one root" },
      { name: "a root with directories: true", directories: true },
      { name: "a root and one nested in it", paths: ["p/root", "p/root/in"] },
      { name: "a file root", paths: ["p/root/f.txt"] },
      ...(WINDOWS
        ? []
        : [
            { name: "a root reached by a link", paths: ["link"] },
            { name: "a root whose followed link goes with it", followSymlinks: true },
          ]),
    ])(
      "reports what changed each time the parent of $name is swapped for a folder already holding a root, and back",
      async ({ paths = ["p/root"], directories = false, followSymlinks = false }) => {
        const base = freshDir();
        const at = (path: string) => join(base, path);
        for (const [folder, name, text] of [
          ["p", "a.txt", "1"],
          ["p-new", "b.txt", "22"],
        ]) {
          mkdirSync(at(`${folder}/root/in`), { recursive: true });
          writeFileSync(at(`${folder}/root/${name}`), "1");
          writeFileSync(at(`${folder}/root/in/${name}`), "1");
          writeFileSync(at(`${folder}/root/f.txt`), text);
        }
        mkdirSync(at("p/root/empty"));
        mkdirSync(at("target"));
        writeFileSync(at("target/t.txt"), "1");
        if (followSymlinks) {
          symlinkSync(at("target"), at("p/root/to"));
        }
        if (paths[0] === "link") {
          symlinkSync(at("p/root"), at("link"));
        }
        const batches = await startCollect(opts({ paths: paths.map(at), directories, followSymlinks }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        renameSync(at("p"), at("p-old"));
        renameSync(at("p-new"), at("p"));
        await w.flush();
        const swapped = step();
        writeFileSync(at("p/root/f.txt"), "333");
        await w.flush();
        const written = step();
        renameSync(at("p"), at("p-new"));
        renameSync(at("p-old"), at("p"));
        await w.flush();

        const root = paths[0];
        const tree = !root.endsWith("f.txt");
        const file = tree ? `${root}/f.txt` : root;
        const both = (name: string) => (tree ? [`${root}/${name}`, `${root}/in/${name}`] : []);
        const onlyOld = [
          ...both("a.txt"),
          ...(directories ? [`${root}/empty`] : []),
          ...(followSymlinks ? [`${root}/to/t.txt`] : []),
        ];
        const events = (type: string, names: string[]) => names.map((name) => `${type} ${name}`);
        expect({ swapped, written, back: step() }).toEqual({
          swapped: [...events("create", both("b.txt")), ...events("delete", onlyOld), `update ${file}`].sort(),
          written: [`update ${file}`],
          back: [...events("create", onlyOld), ...events("delete", both("b.txt")), `update ${file}`].sort(),
        });
      },
    );

    it.each([
      { name: "a root", paths: ["p/root"], files: [], dropped: false },
      { name: "a root whose listed file was just dropped", paths: ["p/root"], files: ["p/root/a.txt"], dropped: true },
      { name: "a root with a listed file", paths: ["p/root"], files: ["p/root/a.txt"], dropped: false },
      { name: "a listed file's folder", paths: [], files: ["p/root/a.txt"], dropped: false },
    ])(
      "reports $name renamed away for another, then swapped back with its parent before a flush()",
      async ({ paths, files, dropped }) => {
        const base = freshDir();
        const at = (path: string) => join(base, path);
        for (const folder of ["p/root", "next", "p-old"]) {
          mkdirSync(at(folder), { recursive: true });
        }
        writeFileSync(at("p/root/a.txt"), "1");
        writeFileSync(at("next/a.txt"), "22");
        const batches = await startCollect(fast({ paths: paths.map(at), files: files.map(at) }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);
        if (dropped) {
          w.setFiles([]);
          await w.flush();
        }

        renameSync(at("p/root"), at("p-old/root"));
        renameSync(at("next"), at("p/root"));
        await waitFor(() => has(batches, at("p/root/a.txt"), "update"));
        const renamed = step();
        renameSync(at("p"), at("p-next"));
        renameSync(at("p-old"), at("p"));
        await w.flush();

        expect({ renamed, back: step() }).toEqual({
          renamed: ["update p/root/a.txt"],
          back: ["update p/root/a.txt"],
        });
      },
    );

    it.skipIf(WINDOWS).each([
      { name: "a root's parent", away: "p", files: 1, after: 0 },
      // away while its files are opened, where the backend opens each; else while it is listed, at once
      {
        name: "a folder of a root",
        away: "p/root/in",
        ...(EVENTS_ON_LOOP ? { files: 1000, after: 2 } : { files: 60, after: 0 }),
      },
    ])("reports a write in $name that was away while start() walked it", async ({ away, files, after }) => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(join(root, "in"), { recursive: true });
      for (let i = 0; i < files; ++i) {
        writeFileSync(join(root, "in", `${i}.txt`), "1");
      }
      const { w, batches } = collect(opts({ paths: root }));
      const step = stepper(batches, base);

      w.start();
      pause(after);
      renameSync(join(base, away), join(base, "away"));
      pause(100); // the walk ends on its thread, before a turn of this one could check the root
      renameSync(join(base, "away"), join(base, away));
      await w.flush();
      step(); // creates for what the walk missed
      const written: string[] = [];
      for (let i = 0; i < files; i += Math.ceil(files / 20)) {
        writeFileSync(join(root, "in", `${i}.txt`), "22");
        written.push(`update p/root/in/${i}.txt`);
      }
      await w.flush();

      expect(step()).toEqual(written.sort());
    });

    it.skipIf(WINDOWS).each(["f.txt", "in"])(
      "reports writes after %s in a root was renamed and back, read while the root's parent was away",
      async (entry) => {
        const base = freshDir();
        const root = join(base, "p", "root");
        mkdirSync(join(root, "in"), { recursive: true });
        writeFileSync(join(root, "f.txt"), "1");
        writeFileSync(join(root, "in", "f.txt"), "1");
        const batches = await startCollect(opts({ paths: root }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        renameSync(join(root, entry), join(root, "x"));
        renameSync(join(root, "x"), join(root, entry));
        renameSync(join(base, "p"), join(base, "away"));
        for (let turn = 0; turn < 5; ++turn) {
          await new Promise(setImmediate); // the loop backends read their events here
        }
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();
        step();
        writeFileSync(join(root, "f.txt"), "22");
        writeFileSync(join(root, "in", "f.txt"), "22");
        await w.flush();

        expect(step()).toEqual(["update p/root/f.txt", "update p/root/in/f.txt"]);
      },
    );

    it.skipIf(WINDOWS).each([
      { kind: "folder", change: "gone then back" },
      { kind: "folder", change: "replaced" },
      { kind: "file", change: "gone then back" },
      { kind: "file", change: "replaced" },
    ])(
      "reports writes behind a followed link whose $kind was $change while the root's parent was away",
      async (row) => {
        const base = freshDir();
        const root = join(base, "p", "root");
        const target = join(base, "ext", "t");
        const written = row.kind === "folder" ? join(target, "f.txt") : target;
        const make = (text: string) => {
          mkdirSync(dirname(written), { recursive: true });
          writeFileSync(written, text);
        };
        mkdirSync(root, { recursive: true });
        make("1");
        symlinkSync(target, join(root, "l"));
        const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        renameSync(join(base, "p"), join(base, "away"));
        renameSync(target, join(base, "ext", "t2"));
        if (row.change === "replaced") {
          make("333");
        }
        for (let turn = 0; turn < 5; ++turn) {
          await new Promise(setImmediate); // the loop backends read their events here
        }
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();
        if (row.change === "gone then back") {
          renameSync(join(base, "ext", "t2"), target);
        }
        await w.flush();
        step();
        writeFileSync(written, "4444");
        await w.flush();

        expect(step()).toEqual([row.kind === "folder" ? "update p/root/l/f.txt" : "update p/root/l"]);
      },
    );

    // FSEvents judges an event by rules read at its path, and keeps a miss.
    it.skipIf(!EVENTS_ON_LOOP)(
      "keeps the rules of a new folder first read while the root's parent was away",
      async () => {
        const base = freshDir();
        const root = join(base, "p", "root");
        const sub = join(root, "sub");
        mkdirSync(join(root, ".git"), { recursive: true });
        writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
        const batches = await startCollect(opts({ paths: root, gitignore: true }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        mkdirSync(sub);
        writeFileSync(join(sub, ".gitignore"), "out.txt\n");
        writeFileSync(join(sub, "in.txt"), "1");
        writeFileSync(join(sub, "out.txt"), "1");
        renameSync(join(base, "p"), join(base, "away"));
        for (let turn = 0; turn < 5; ++turn) {
          await new Promise(setImmediate); // the loop backends read their events here
        }
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();
        const made = step();
        writeFileSync(join(sub, "in.txt"), "22");
        writeFileSync(join(sub, "out.txt"), "22");
        await w.flush();

        const paths = [...made, ...step()].map((event) => event.slice(event.indexOf(" ") + 1));
        expect(paths).toContain("p/root/sub/in.txt");
        expect(paths).not.toContain("p/root/sub/out.txt");
      },
    );

    it.skipIf(!EVENTS_ON_LOOP)(
      "keeps the rules of a new work tree found while the root's parent was away",
      async () => {
        const base = freshDir();
        const root = join(base, "p", "root");
        const repo = join(root, "repo");
        mkdirSync(root, { recursive: true });
        const batches = await startCollect(opts({ paths: root, gitignore: true }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        for (const dir of ["info", "objects", "refs"]) {
          mkdirSync(join(repo, ".git", dir), { recursive: true });
        }
        writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(repo, ".git", "info", "exclude"), "out.txt\n");
        writeFileSync(join(repo, "in.txt"), "1");
        writeFileSync(join(repo, "out.txt"), "1");
        renameSync(join(base, "p"), join(base, "away"));
        for (let turn = 0; turn < 5; ++turn) {
          await new Promise(setImmediate); // the loop backends read their events here
        }
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush(); // the root check: what the rules' files say now
        await w.flush();
        step();
        writeFileSync(join(repo, "in.txt"), "22");
        writeFileSync(join(repo, "out.txt"), "22");
        await w.flush();

        expect(step()).toEqual(["update p/root/repo/in.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports writes in a folder read again while the root's parent was away, a file in it listed too",
      async () => {
        const base = freshDir();
        const folder = join(base, "p", "root", "in");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "f.txt"), "1");
        writeFileSync(join(folder, "listed.txt"), "1");
        const batches = await startCollect(
          opts({ paths: join(base, "p", "root"), files: [join(folder, "listed.txt")] }),
        );
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        writeFileSync(join(folder, "new.txt"), "1");
        renameSync(join(base, "p"), join(base, "away"));
        for (let turn = 0; turn < 5; ++turn) {
          await new Promise(setImmediate); // the loop backends read their events here
        }
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();
        step();
        writeFileSync(join(folder, "f.txt"), "22");
        await w.flush();

        expect(step()).toEqual(["update p/root/in/f.txt"]);
      },
    );

    it("reports a root swapped with its parent just before setPaths() adds another root", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      const added = join(base, "added");
      mkdirSync(root, { recursive: true });
      mkdirSync(join(base, "p-new", "root"), { recursive: true });
      mkdirSync(added);
      writeFileSync(join(root, "a.txt"), "1");
      writeFileSync(join(base, "p-new", "root", "b.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(join(base, "p"), join(base, "p-old"));
      renameSync(join(base, "p-new"), join(base, "p"));
      w.setPaths([root, added]);
      await w.flush();

      expect(step()).toEqual(["create p/root/b.txt", "delete p/root/a.txt"]);
    });

    it("watches a root again once its parent is moved away after a change inside it was delivered", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      writeFileSync(join(root, "f.txt"), "22");
      await w.flush();
      const written = step();
      renameSync(join(base, "p"), join(base, "p-old"));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "g.txt"), "1");
      await w.flush();

      expect({ written, replaced: step() }).toEqual({
        written: ["update p/root/f.txt"],
        replaced: ["create p/root/g.txt", "delete p/root/f.txt"],
      });
    });

    it("keeps watching a link root inside another root's folder when the folder is replaced", async () => {
      const base = freshDir();
      const target = join(base, "t");
      const a = join(base, "a");
      mkdirSync(target);
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(a, "x"), { recursive: true });
      symlinkSync(target, join(a, "x", "link"));
      // poll scans at a flush() alone: one of its own, on the pool, may see the folder gone between two calls here
      const batches = await startCollect(opts({ paths: [a, join(a, "x", "link")], pollIntervalMs: 60_000 }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      mkdirSync(join(base, "x2"));
      symlinkSync(target, join(base, "x2", "link"));
      renameSync(join(a, "x"), join(base, "old"));
      renameSync(join(base, "x2"), join(a, "x"));
      await w.flush();
      const renamedOver = step();
      rmSync(join(a, "x"), { recursive: true });
      mkdirSync(join(a, "x"));
      symlinkSync(target, join(a, "x", "link"));
      await w.flush();
      const recreated = step();
      writeFileSync(join(target, "f.txt"), "22");
      await w.flush();

      expect({ renamedOver, recreated, written: step() }).toEqual({
        renamedOver: [],
        recreated: [],
        written: ["update a/x/link/f.txt"],
      });
    });

    it.each([
      {
        name: "its folder replaced",
        remove: (a: string) => {
          rmSync(join(a, "x"), { recursive: true });
          mkdirSync(join(a, "x"));
        },
      },
      { name: "the link removed", remove: (a: string) => rmSync(join(a, "x", "link")) },
    ])(
      "keeps watching a link root inside another root's folder, $name and the link made again a moment later",
      async (c) => {
        const base = freshDir();
        const target = join(base, "t");
        const a = join(base, "a");
        mkdirSync(target);
        writeFileSync(join(target, "f.txt"), "1");
        mkdirSync(join(a, "x"), { recursive: true });
        symlinkSync(target, join(a, "x", "link"));
        const batches = await startCollect(opts({ paths: [a, join(a, "x", "link")] }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        c.remove(a);
        await aMomentLater(); // the removal's events handled while the link root is missing
        symlinkSync(target, join(a, "x", "link"));
        await w.flush();
        const recreated = step();
        writeFileSync(join(target, "f.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the missing root: f.txt gone, then back.
        const missed = [[], ["create a/x/link/f.txt", "delete a/x/link/f.txt"], ["update a/x/link/f.txt"]];
        expect(SCANS_BESIDE_JS ? missed : [[]]).toContainEqual(recreated);
        expect(step()).toEqual(["update a/x/link/f.txt"]);
      },
    );

    it("watches a link root inside another root's folder again once the removed folder is recreated", async () => {
      const base = freshDir();
      const target = join(base, "t");
      const a = join(base, "a");
      mkdirSync(target);
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(a, "x"), { recursive: true });
      symlinkSync(target, join(a, "x", "link"));
      const batches = await startCollect(fast({ paths: [a, join(a, "x", "link")] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(join(a, "x"), { recursive: true });
      await waitFor(() => has(batches, join(a, "x", "link", "f.txt"), "delete")); // with no flush()
      step();
      mkdirSync(join(a, "x"));
      symlinkSync(target, join(a, "x", "link"));
      await w.flush();
      const recreated = step();
      writeFileSync(join(target, "f.txt"), "22");
      await w.flush();

      expect({ recreated: recreated.includes("create a/x/link/f.txt"), written: step() }).toEqual({
        recreated: true,
        written: ["update a/x/link/f.txt"],
      });
    });

    it("watches a symlink root once it points elsewhere, reporting what changed", async () => {
      const base = freshDir();
      const t1 = join(base, "t1");
      const t2 = join(base, "t2");
      const link = join(base, "link");
      mkdirSync(t1);
      mkdirSync(t2);
      writeFileSync(join(t1, "a.txt"), "1");
      writeFileSync(join(t1, "b.txt"), "1");
      writeFileSync(join(t2, "b.txt"), "22");
      writeFileSync(join(t2, "c.txt"), "1");
      symlinkSync(t1, link);
      const batches = await startCollect(opts({ paths: link }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.pause(); // the two steps delivered as one
      rmSync(link);
      symlinkSync(t2, link);
      await w.flush();
      w.resume();
      const retargeted = step();
      writeFileSync(join(t2, "d.txt"), "1");
      await w.flush();

      expect({ retargeted, written: step() }).toEqual({
        retargeted: ["create link/c.txt", "delete link/a.txt", "update link/b.txt"],
        written: ["create link/d.txt"],
      });
    });

    it.each(["dir", "junction"] as const)(
      "delivers a %s link root's new target without a flush() once it points elsewhere",
      async (type) => {
        const base = freshDir();
        const link = join(base, "link");
        mkdirSync(join(base, "t1"));
        mkdirSync(join(base, "t2"));
        writeFileSync(join(base, "t1", "a.txt"), "1");
        writeFileSync(join(base, "t2", "b.txt"), "1");
        symlinkSync(join(base, "t1"), link, type);
        const batches = await startCollect(fast({ paths: link }));

        rmSync(link);
        symlinkSync(join(base, "t2"), link, type);
        await waitFor(() => has(batches, join(link, "b.txt"), "create"));
        const retargeted = seenIn(base, batches.splice(0)).sort();
        writeFileSync(join(base, "t2", "b.txt"), "22");
        await waitFor(() => has(batches, join(link, "b.txt"), "update"));

        expect({ retargeted, written: seenIn(base, batches) }).toEqual({
          retargeted: ["create link/b.txt", "delete link/a.txt"],
          written: ["update link/b.txt"],
        });
      },
    );

    it("watches a symlink root to a file as the file it points at", async () => {
      const base = freshDir();
      const link = join(base, "link");
      writeFileSync(join(base, "f1.txt"), "1");
      writeFileSync(join(base, "f2.txt"), "22");
      symlinkSync(join(base, "f1.txt"), link);
      const batches = await startCollect(opts({ paths: link }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.pause(); // the two steps delivered as one
      rmSync(link);
      symlinkSync(join(base, "f2.txt"), link);
      await w.flush();
      w.resume();
      const retargeted = step();
      writeFileSync(join(base, "f2.txt"), "333");
      await w.flush();
      const written = step();
      rmSync(join(base, "f2.txt"));
      await w.flush();
      const dangling = step();
      writeFileSync(join(base, "f2.txt"), "4444");
      await w.flush();
      const resolved = step();
      rmSync(link);
      await w.flush();

      expect({ retargeted, written, dangling, resolved, removed: step() }).toEqual({
        retargeted: ["update link"],
        written: ["update link"],
        dangling: ["delete link"],
        resolved: ["create link"],
        removed: ["delete link"],
      });
    });

    it("watches a root missing at start once it is created", async () => {
      const base = freshDir();
      const root = join(base, "root");
      const batches = await startCollect(opts({ paths: root, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      await w.flush();
      const created = step();
      writeFileSync(join(root, "a.txt"), "22");
      await w.flush();

      expect({ created, written: step() }).toEqual({
        created: ["create root", "create root/a.txt"],
        written: ["update root/a.txt"],
      });
    });

    it("reports a root swapped with its parent by itself, without a flush()", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      mkdirSync(join(base, "p-new", "root"), { recursive: true });
      writeFileSync(join(base, "p-new", "root", "b.txt"), "1");
      const batches = await startCollect(fast({ paths: root }));

      renameSync(join(base, "p"), join(base, "p-old"));
      renameSync(join(base, "p-new"), join(base, "p"));
      await waitFor(() => has(batches, join(root, "b.txt"), "create")).catch(() => {}); // within two presence checks

      expect(has(batches, join(root, "b.txt"), "create")).toBe(true);
    });

    it("reports a removed root by itself, without a flush()", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      const batches = await startCollect(fast({ paths: root, directories: true }));

      rmSync(join(base, "p"), { recursive: true }); // the root folder's own delete is all there is
      await waitFor(() => has(batches, root, "delete")).catch(() => {}); // within the presence check's 500 ms

      expect(has(batches, root, "delete")).toBe(true);
    });

    it("reports a root setPaths() added once it is removed", async () => {
      const base = freshDir();
      const first = join(base, "first");
      const added = join(base, "added");
      mkdirSync(first);
      mkdirSync(added);
      const batches = await startCollect(opts({ paths: first, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.setPaths([first, added]);
      await w.flush();
      step();
      rmSync(added, { recursive: true });
      await w.flush();

      expect(step()).toEqual(["delete added"]);
    });

    it("watches a root setPaths() adds while it is missing, once it is created", async () => {
      const base = freshDir();
      const root = join(base, "later");
      const batches = await startCollect(opts({ paths: join(base, "first"), directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.setPaths([root]);
      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      await w.flush();

      expect(step()).toEqual(["create later", "create later/a.txt"]);
    });

    it("reports an atomic save of a single-file root as an update, and keeps watching it", async () => {
      const base = freshDir();
      const file = join(base, "a.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: file }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      writeFileSync(join(base, "a.txt.tmp"), "22");
      renameSync(join(base, "a.txt.tmp"), file);
      await w.flush();
      const saved = step();
      writeFileSync(file, "333");
      await w.flush();

      expect({ saved, written: step() }).toEqual({ saved: ["update a.txt"], written: ["update a.txt"] });
    });

    it("keeps watching a single-file root whose parent's parent is moved away and back", async () => {
      const base = freshDir();
      const file = join(base, "p", "d", "f.txt");
      mkdirSync(join(base, "p", "d"), { recursive: true });
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: file }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(join(base, "p"), join(base, "away"));
      renameSync(join(base, "away"), join(base, "p"));
      await w.flush();
      const movedBack = step();
      writeFileSync(file, "22");
      await w.flush();

      expect({ movedBack, written: step() }).toEqual({ movedBack: [], written: ["update p/d/f.txt"] });
    });

    it.each([
      { mode: "paths", above: "p", root: "p/r" },
      { mode: "paths", above: "p", root: "p/m/r" },
      { mode: "paths", above: "p/m", root: "p/m/r", outer: "p" },
      { mode: "paths", above: "p/m", root: "p/m/r", outer: "p", ignore: ["m"] },
      { mode: "files", above: "p", root: "p/r" },
      { mode: "files", above: "p/m", root: "p/m/r" },
      { mode: "files", above: "p/m", root: "p/m/r", outer: "p" },
    ])(
      "reports what changed under a $mode watcher's $root while $above was renamed away, once it is back (outer root: $outer, ignore: $ignore)",
      async ({ mode, above, root: at, outer, ignore }) => {
        const base = freshDir();
        const root = join(base, at);
        const listed = ["a.txt", "b.txt"].map((f) => join(root, f));
        mkdirSync(root, { recursive: true });
        const outerFile = outer === undefined ? [] : [join(base, outer, "x.txt")];
        [...listed, ...outerFile].forEach((f) => writeFileSync(f, "1"));
        const batches = await startCollect(
          opts({
            ...(mode === "files"
              ? { files: [...listed, ...outerFile] }
              : { paths: [root, ...outerFile.map((f) => dirname(f))], ignore }),
            pollIntervalMs: 60_000, // poll scans at a flush() alone: one of its own may see the folder away
          }),
        );
        const w = watchers[watchers.length - 1];
        const away = join(base, "away");
        const rootAway = join(away, at.slice(above.length));

        renameSync(join(base, above), away);
        writeFileSync(join(rootAway, "a.txt"), "22");
        rmSync(join(rootAway, "b.txt"));
        writeFileSync(join(rootAway, "new.txt"), "1");
        renameSync(away, join(base, above));
        await w.flush();
        const movedBack = netIn(root, batches.splice(0));
        writeFileSync(listed[0], "333");
        await w.flush();

        expect({ movedBack, written: netIn(root, batches) }).toEqual({
          movedBack: [...(mode === "files" ? [] : ["create new.txt"]), "delete b.txt", "update a.txt"],
          written: ["update a.txt"],
        });
      },
    );

    it.each(["paths", "files"])(
      "reports by itself what changed under a %s watcher's root while its parent folder was renamed away",
      async (mode) => {
        const base = freshDir();
        const file = join(base, "p", "r", "a.txt");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "1");
        const batches = await startCollect(fast(mode === "files" ? { files: [file] } : { paths: dirname(file) }));

        renameSync(join(base, "p"), join(base, "away"));
        writeFileSync(join(base, "away", "r", "a.txt"), "22");
        renameSync(join(base, "away"), join(base, "p"));
        await waitFor(() => batches.length > 0).catch(() => {}); // the root checks, twice a second

        expect(netIn(base, batches)).toEqual(["update p/r/a.txt"]);
      },
    );

    it.each([
      { made: "made", above: "", before: undefined, back: ["create sub/.gitignore"] },
      { made: "that is ignored made", above: ".gitignore\n", before: undefined, back: [] },
      { made: "changed", above: "", before: "other.txt\n", back: ["delete sub/out.txt", "update sub/.gitignore"] },
    ])(
      "judges by a .gitignore $made and asked about while a folder above the root was renamed away, once it is back",
      async ({ above, before, back }) => {
        const base = freshDir();
        const root = join(base, "p", "r");
        mkdirSync(join(root, ".git"), { recursive: true });
        const write = (at: string, name: string, text: string) => {
          mkdirSync(join(base, at, "r", "sub"), { recursive: true });
          writeFileSync(join(base, at, "r", "sub", name), text);
        };
        writeFileSync(join(root, ".gitignore"), above);
        if (before !== undefined) {
          write("p", ".gitignore", before);
          write("p", "out.txt", "1");
        }
        const env = { HOME: join(base, "home"), XDG_CONFIG_HOME: join(base, "xdg") };
        const batches = await startCollect(opts({ paths: root, gitignore: true, env }));
        const w = watchers[watchers.length - 1];

        renameSync(join(base, "p"), join(base, "away"));
        write("away", ".gitignore", "out.txt\n");
        write("away", "out.txt", "1");
        w.isIgnored(join(root, "sub", "out.txt")); // its rules looked for while its path reaches nothing
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();
        const movedBack = netIn(root, batches.splice(0));
        write("p", "out.txt", "22");
        await w.flush();

        expect({ movedBack, written: netIn(root, batches) }).toEqual({ movedBack: back, written: [] });
      },
    );

    // What a listed link reaches, changed while a folder above the target was away: no event tells, a walk does.
    it.runIf(label === "default" && process.platform === "darwin")(
      "walks the root for a folder above it renamed, not while one stays nor for an entry made in it",
      async () => {
        const base = freshDir();
        const link = join(base, "p", "r", "link");
        const target = join(base, "out", "d", "t.txt");
        [link, target].forEach((at) => mkdirSync(dirname(at), { recursive: true }));
        writeFileSync(target, "1");
        symlinkSync(target, link);
        await startCollect(opts({ files: [link] })); // takes the events of the writes above
        const batches = await startCollect(opts({ files: [link] }));
        const w = watchers[watchers.length - 1];

        renameSync(join(base, "out"), join(base, "away"));
        writeFileSync(join(base, "away", "d", "t.txt"), "22");
        renameSync(join(base, "away"), join(base, "out"));
        writeFileSync(join(base, "p", "x.txt"), "1");
        await w.flush();
        const stayed = netIn(base, batches.splice(0));
        renameSync(join(base, "p"), join(base, "away"));
        renameSync(join(base, "away"), join(base, "p"));
        await w.flush();

        expect({ stayed, renamed: netIn(base, batches) }).toEqual({ stayed: [], renamed: ["update p/r/link"] });
      },
    );

    it.skipIf(WINDOWS)("judges by the file a symlink .gitignore, itself ignored, became while watched", async () => {
      const base = freshDir();
      const root = join(base, "r");
      mkdirSync(join(root, ".git"), { recursive: true });
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, ".gitignore"), ".gitignore\n");
      symlinkSync(join(root, "none"), join(root, "sub", ".gitignore"));
      writeFileSync(join(root, "sub", "out.txt"), "1");
      const env = { HOME: join(base, "home"), XDG_CONFIG_HOME: join(base, "xdg") };
      // Takes the events of the writes above: one of them would have the watcher below read sub's rules again.
      await startCollect(opts({ paths: root }));
      const batches = await startCollect(opts({ paths: root, gitignore: true, env }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(base, "rules"), "out.txt\n");
      renameSync(join(base, "rules"), join(root, "sub", ".gitignore"));
      await w.flush();

      expect(netIn(root, batches)).toEqual(["delete sub/out.txt"]);
    });

    it("watches a member again once its removed folder is recreated (files mode)", async () => {
      const base = freshDir();
      const member = join(base, "f", "m.txt");
      mkdirSync(join(base, "f"));
      writeFileSync(member, "1");
      const batches = await startCollect(opts({ files: [member] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(join(base, "f"), { recursive: true });
      await w.flush();
      const removed = step();
      mkdirSync(join(base, "f"));
      writeFileSync(member, "1");
      await w.flush();
      const recreated = step();
      writeFileSync(member, "22");
      await w.flush();

      expect({ removed, recreated, written: step() }).toEqual({
        removed: ["delete f/m.txt"],
        recreated: ["create f/m.txt"],
        written: ["update f/m.txt"],
      });
    });
  });
}
