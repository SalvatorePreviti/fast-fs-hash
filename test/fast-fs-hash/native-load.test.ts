import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

const PKG_DIR = join(__dirname, "..", "..", "packages", "fast-fs-hash");

describe("loading the native addon", () => {
  it("fails with one error naming both builds when the dist was built from other native sources", () => {
    const dist = readFileSync(join(PKG_DIR, "dist", "index.cjs"), "utf8");
    const addonId = (require(join(PKG_DIR, "build", "Release", "fast_fs_hash.node")) as { buildId?: string }).buildId;
    // A sibling of dist/, so the copy finds the same build/Release addon.
    const dir = join(PKG_DIR, `dist-native-load-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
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
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("calling the native addon with arguments of other shapes than its JavaScript passes", () => {
  it("throws, never aborts the process", () => {
    // Each call's outcome: the error it threw (its class and message), or the type of what it returned.
    const script = `
      const b = require(${JSON.stringify(join(PKG_DIR, "build", "Release", "fast_fs_hash.node"))});
      const throwing = new Proxy({}, { get() { throw new Error("getter threw"); } });
      const calls = {
        "watchStart()": () => b.watchStart(),
        "watchStart(0, onChange)": () => b.watchStart(0, () => {}),
        "watchStart({}, 0)": () => b.watchStart({}, 0),
        "watchStart(throwing getters)": () => b.watchStart(throwing, () => {}),
        "watchStart(symbol backend)": () => {
          const h = b.watchStart({ backend: Symbol() }, () => {});
          b.watchClose(h);
          return h;
        },
        "watchWriteSnapshot(0, path)": () => b.watchWriteSnapshot(0, "/x"),
        "watchWriteSnapshot(root, {})": () => b.watchWriteSnapshot("/", {}),
        "watchEventsSince(0, path)": () => b.watchEventsSince(0, "/x"),
        "watchEventsSince(root, {})": () => b.watchEventsSince("/", {}),
      };
      const out = {};
      for (const [name, call] of Object.entries(calls)) {
        try { out[name] = typeof call(); } catch (e) { out[name] = e.constructor.name + ": " + e.message; }
      }
      console.log(JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

    const start = "TypeError: watchStart: expected (config: object, onChange: function)";
    const snapshot = "TypeError: watchWriteSnapshot: expected (root: string, snapshotPath: string, ...)";
    const since = "TypeError: watchEventsSince: expected (root: string, snapshotPath: string, ...)";
    expect({
      status: r.status,
      aborted: r.stderr.includes("FATAL ERROR"),
      out: r.stdout && JSON.parse(r.stdout),
    }).toEqual({
      status: 0,
      aborted: false,
      out: {
        "watchStart()": start,
        "watchStart(0, onChange)": start,
        "watchStart({}, 0)": start,
        "watchStart(throwing getters)": "Error: getter threw",
        "watchStart(symbol backend)": "number",
        "watchWriteSnapshot(0, path)": snapshot,
        "watchWriteSnapshot(root, {})": snapshot,
        "watchEventsSince(0, path)": since,
        "watchEventsSince(root, {})": since,
      },
    });
  });
});
