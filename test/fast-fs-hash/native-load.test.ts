import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { binding as b } from "../../packages/fast-fs-hash/src/core/init-native";
import { toComparablePath } from "../../packages/fast-fs-hash/src/core/utils";
import { tmpRoot } from "./_tmp-root";

const PKG_DIR = join(__dirname, "..", "..", "packages", "fast-fs-hash");

describe("loading the native addon", () => {
  it("fails with one error naming both builds when the dist was built from other native sources", () => {
    const dist = readFileSync(join(PKG_DIR, "dist", "index.cjs"), "utf8");
    const addonId = (require(join(PKG_DIR, "build", "Release", "fast_fs_hash.node")) as { buildId?: string }).buildId;
    // A package outside the checkout, its build/ a link to the real one: the copies find the same addon.
    const pkg = tmpRoot("native-load");
    const dir = join(pkg, "dist");
    mkdirSync(dir, { recursive: true });
    try {
      symlinkSync(join(PKG_DIR, "build"), join(pkg, "build"), "junction");
      writeFileSync(join(dir, "same.cjs"), dist);
      writeFileSync(join(dir, "other.cjs"), dist.replaceAll(`"${addonId}"`, '"0123456789abcdef"'));
      const load = (file: string) => {
        const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(join(dir, file))})`], {
          encoding: "utf8",
        });
        return { status: r.status, stderr: r.stderr };
      };
      const same = load("same.cjs");
      const other = load("other.cjs");

      expect({
        same: same.status,
        other: other.status,
        named: other.stderr.includes(`addon ${addonId}, JavaScript 0123456789abcdef`),
        aborted: other.stderr.includes("FATAL ERROR"),
      }).toEqual({ same: 0, other: 1, named: true, aborted: false });
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });

  it("does not load node:fs/promises until a call needs it", () => {
    const script = `require(${JSON.stringify(join(PKG_DIR, "dist", "index.cjs"))}); console.log(process.moduleLoadList.join())`;
    const { stdout, stderr } = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(stdout, stderr).toContain("NativeModule path");
    expect(stdout).not.toContain("NativeModule internal/fs/promises");
  });
});

describe("calling the native addon with arguments of other shapes than its JavaScript passes", () => {
  it("throws, never aborts the process", () => {
    // Each call's outcome: the class of the error it threw, or what it returned. Argument lists as long as the
    // JavaScript's: a later argument's read after a failed one is what aborted.
    const script = `
      const b = require(${JSON.stringify(join(PKG_DIR, "build", "Release", "fast_fs_hash.node"))});
      const throwing = new Proxy({}, { get() { throw new Error("getter threw"); } });
      const throwingAt = (i) => {
        const list = ["/nonexistent-t166/a", "/nonexistent-t166/b"];
        Object.defineProperty(list, i, { get() { throw new Error("element getter threw"); } });
        return list;
      };
      const fn = () => {};
      const calls = {
        "watchStart()": () => b.watchStart(),
        "watchStart(0, onChange)": () => b.watchStart(0, fn),
        "watchStart({}, 0)": () => b.watchStart({}, 0),
        "watchStart(throwing getters)": () => b.watchStart(throwing, fn),
        "watchStart(a roots element throws)": () => b.watchStart({ roots: throwingAt(0), backend: "poll" }, fn),
        "watchStart(the last files element throws)": () =>
          b.watchStart({ roots: ["/nonexistent-t166"], files: throwingAt(1), backend: "poll" }, fn),
        "watchStart(symbol backend)": () => {
          const h = b.watchStart({ backend: Symbol() }, fn);
          const name = b.watchBackend(h);
          b.watchClose(h);
          return name;
        },
        "watchWriteSnapshot(0, path)": () => b.watchWriteSnapshot(0, "/nonexistent-t157", undefined, true),
        "watchWriteSnapshot(root, {})": () => b.watchWriteSnapshot("/nonexistent-t157", {}, undefined, true),
        "watchEventsSince(0, path)": () => b.watchEventsSince(0, "/nonexistent-t157", undefined, true, true),
        "watchEventsSince(root, {})": () => b.watchEventsSince("/nonexistent-t157", {}, undefined, true, true),
        "ignoreCreate(throwing getters)": () => b.ignoreCreate(throwing),
        "ignoreCreate(gitignore throwing getters)": () => b.ignoreCreate({ gitignore: throwing }),
        "ignoreCreate(gitignore home 1)": () =>
          b.ignoreTest(b.ignoreCreate({ gitignore: { home: 1 } }), "/a/x", ["/a"], false, false),
      };
      const out = {};
      for (const [name, call] of Object.entries(calls)) {
        try {
          const r = call();
          out[name] = typeof r === "object" ? "promise" : r;
          if (r && typeof r.then === "function") r.then(fn, fn);
        } catch (e) {
          out[name] = e.constructor.name;
        }
      }
      console.log(JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

    expect({
      status: r.status,
      aborted: r.stderr.includes("FATAL ERROR"),
      out: r.stdout && JSON.parse(r.stdout),
    }).toEqual({
      status: 0,
      aborted: false,
      out: {
        "watchStart()": "TypeError",
        "watchStart(0, onChange)": "TypeError",
        "watchStart({}, 0)": "TypeError",
        "watchStart(throwing getters)": "Error",
        "watchStart(a roots element throws)": "Error",
        "watchStart(the last files element throws)": "Error",
        "watchStart(symbol backend)": "poll",
        "watchWriteSnapshot(0, path)": "TypeError",
        "watchWriteSnapshot(root, {})": "TypeError",
        "watchEventsSince(0, path)": "TypeError",
        "watchEventsSince(root, {})": "TypeError",
        "ignoreCreate(throwing getters)": "Error",
        "ignoreCreate(gitignore throwing getters)": "Error",
        "ignoreCreate(gitignore home 1)": false,
      },
    });
  });

  it("keeps a watcher's targets when a new roots or files list throws while read", async () => {
    // Watcher.ts hands the binding '/'-joined paths with an upper-case drive (toComparablePath) and gets its events
    // so.
    const dir = toComparablePath(realpathSync(mkdtempSync(join(tmpdir(), `ffh-set-targets-${process.pid}-`))));
    const tree = posix.join(dir, "tree");
    const member = posix.join(dir, "m.txt");
    mkdirSync(tree);
    writeFileSync(member, "0");
    const events: string[] = [];
    const config = {
      roots: [tree],
      files: [member],
      ignore: b.ignoreCreate({ paths: [], final: [], depth: -1, rules: [], defaults: [], gitignore: null }),
      followSymlinks: false,
      directories: false,
      pollIntervalMs: 10,
      debounceMs: 0,
      maxDebounceMs: 0,
      leading: false,
      alwaysStat: false,
      ref: false,
      backend: "poll" as const,
      waitForGit: false,
      gitState: false,
      gitTracked: false,
      git: null,
      since: undefined,
      snapshot: undefined,
      snapshotKey: "",
    };
    const handle = b.watchStart(config, (batch) => {
      batch.paths.forEach((path, i) => events.push(`${batch.types[i]} ${path}`));
    });
    const throwingAt0 = (list: string[]) => {
      Object.defineProperty(list, 0, {
        get() {
          throw new Error("element getter threw");
        },
      });
      return list;
    };
    try {
      await b.watchFlush(handle);
      expect(() => b.watchSetTargets(handle, throwingAt0([tree, posix.join(dir, "missing")]), [member])).toThrow(
        "element getter threw",
      );
      // Each write is one step on the disk: a poll between a file emptied and written tells of two
      writeFileSync(posix.join(tree, "a.txt"), "");
      await b.watchFlush(handle);
      const afterRoots = events.splice(0);
      expect(() => b.watchSetTargets(handle, [tree], throwingAt0([member, posix.join(dir, "other.txt")]))).toThrow(
        "element getter threw",
      );
      appendFileSync(member, "1");
      await b.watchFlush(handle);

      // 1: a create, 2: an update.
      expect({ afterRoots, afterFiles: events }).toEqual({
        afterRoots: [`1 ${posix.join(tree, "a.txt")}`],
        afterFiles: [`2 ${member}`],
      });
    } finally {
      await b.watchClose(handle);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the build id the build scripts compare", () => {
  it("is found in the addon's bytes, so a build of one half can tell the other's", () => {
    const addon = join(PKG_DIR, "build", "Release", "fast_fs_hash.node");
    const lib = join(PKG_DIR, "..", "..", "scripts", "lib", "native-build-id.js");
    const script = `
      import { holdsOtherBuildId } from ${JSON.stringify(pathToFileURL(lib).href)};
      const addon = ${JSON.stringify(addon)};
      const { buildId } = (await import("node:module")).createRequire(import.meta.url)(addon);
      console.log(JSON.stringify({
        own: holdsOtherBuildId(addon, buildId),
        other: holdsOtherBuildId(addon, "0f1e2d3c4b5a6978"),
        absent: holdsOtherBuildId(addon + ".absent", "0f1e2d3c4b5a6978"),
      }));
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

    expect({ status: r.status, stderr: r.stderr, out: r.stdout && JSON.parse(r.stdout) }).toEqual({
      status: 0,
      stderr: "",
      out: { own: false, other: true, absent: false },
    });
  });
});
