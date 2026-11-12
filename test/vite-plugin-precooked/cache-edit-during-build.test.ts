import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PrecookedLogger } from "vite-plugin-precooked";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-edit-build-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** What each attempt's change does: edit the entry, remove it, or remove the first extra input file. */
type Change = "edit" | "remove entry" | "remove extra";

function setup(edits: number, change: Change, extraInputFiles: readonly string[] = []) {
  const pkgRoot = path.join(dir, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "@precooked-fixtures/pkg", type: "module" }),
  );
  const entry = path.join(pkgRoot, "index.mjs");
  writeFileSync(entry, `export const value = "v1";\n`);
  const cacheDir = path.join(dir, ".cache");
  let editsLeft = edits;
  let version = 1;
  let builds = 0;
  const make = (logger?: PrecookedLogger) =>
    definePrecookedBundles(
      [
        {
          name: "edited",
          entries: { "@precooked-fixtures/pkg": entry },
          extraInputFiles,
          rolldown: (d) => ({
            ...d,
            plugins: [
              ...(Array.isArray(d.plugins) ? d.plugins : []),
              {
                name: "edit-after-read",
                buildStart: () => {
                  ++builds;
                },
                // Every module is read by now: the edit lands between the build's read and its end.
                generateBundle: () => {
                  if (editsLeft > 0) {
                    --editsLeft;
                    if (change === "remove entry") {
                      rmSync(entry);
                    } else if (change === "remove extra") {
                      rmSync(extraInputFiles[0] as string);
                    } else {
                      writeFileSync(entry, `export const value = "v${++version}";\n`);
                    }
                  }
                },
              },
            ],
          }),
        },
      ],
      { cacheDir, logger },
    );
  return { make, entry, builds: () => builds };
}

/** The version the artifact holds: its `vN` string, in any quotes (the artifact is minified). */
const versionOf = (file: string): string | undefined => /["'`](v\d+)["'`]/.exec(readFileSync(file, "utf8"))?.[1];

test("a source edited while its bundle builds is built again, and the next run never serves the old bundle", async () => {
  const make = setup(1, "edit").make;

  const first = make();
  const firstVersion = versionOf((await first.resolve("edited")).file);
  await first.dispose();
  const second = make();
  const secondBuilt = await second.resolve("edited");
  const secondVersion = versionOf(secondBuilt.file);
  await second.dispose();

  expect({ firstVersion, secondVersion, secondFromCache: secondBuilt.fromCache }).toEqual({
    firstVersion: "v2",
    secondVersion: "v2",
    secondFromCache: true,
  });
});

test("a source edited during every attempt is served as last built, and the next run builds it afresh", async () => {
  const make = setup(3, "edit").make; // each of the three attempts edits after its read: v1 → v2 → v3 → v4

  const first = make();
  const firstVersion = versionOf((await first.resolve("edited")).file);
  await first.dispose();
  const second = make();
  const secondBuilt = await second.resolve("edited");
  const secondVersion = versionOf(secondBuilt.file);
  await second.dispose();

  expect({ firstVersion, secondVersion, secondFromCache: secondBuilt.fromCache }).toEqual({
    firstVersion: "v3",
    secondVersion: "v4",
    secondFromCache: false,
  });
});

test("a source removed while its bundle builds serves what that build read with a warning, and the next run fails", async () => {
  const make = setup(1, "remove entry").make;
  const warnings: string[] = [];

  const outcome = async () => {
    const handle = make({ warn: (message) => warnings.push(message) });
    const result = await handle.resolve("edited").then(
      (built) => versionOf(built.file),
      () => "failed",
    );
    await handle.dispose();
    return result;
  };

  const first = await outcome();
  const warned = warnings.length;
  expect({ first, warned, second: await outcome() }).toEqual({ first: "v1", warned: 1, second: "failed" });
});

test("an extra input file that does not exist costs one build, as any other bundle", async () => {
  const fixture = setup(0, "edit", [path.join(dir, "absent.env")]);

  const handle = fixture.make();
  await handle.resolve("edited");
  await handle.dispose();

  expect(fixture.builds()).toBe(1);
});

test("a source written during every attempt of the first build reaches a listener once the watcher starts", async () => {
  const fixture = setup(3, "edit"); // the three attempts all move: v3 built, v4 on disk
  let started!: () => void;
  const watcherStarted = new Promise<void>((resolve) => (started = resolve));
  const handle = fixture.make({ debug: (message) => message === "watcher started" && started() });
  const seen: (string | undefined)[] = [];
  const fired = new Promise<void>((resolve) => {
    handle._subscribe("edited", (built) => {
      seen.push(versionOf(built.file));
      resolve();
    });
  });

  const first = versionOf((await handle.resolve("edited")).file);
  await watcherStarted;
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("no rebuild within 4s after the watcher started")), 4000),
  );
  await Promise.race([fired, timeout]);
  await handle.dispose();

  expect({ first, seen }).toEqual({ first: "v3", seen: ["v4"] });
});

test("an extra input file removed while its bundle builds is not recorded as cached", async () => {
  const extra = path.join(dir, "template.txt");
  writeFileSync(extra, "t1");
  const fixture = setup(1, "remove extra", [extra]);

  const first = fixture.make();
  await first.resolve("edited");
  await first.dispose();
  const second = fixture.make();
  const secondBuilt = await second.resolve("edited");
  await second.dispose();

  expect(secondBuilt.fromCache).toBe(false);
});
