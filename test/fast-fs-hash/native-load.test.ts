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
