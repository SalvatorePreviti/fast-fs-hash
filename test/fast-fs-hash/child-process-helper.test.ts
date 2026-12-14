/**
 * Tests: the child process helper the watcher and locking tests fork.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

const CHILD_SCRIPT = join(__dirname, "_child-process-helper.mjs");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the child process helper", () => {
  it("exits once the process that forked it dies, a ref'd watcher open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ffh-helper-parent-"));
    // A parent that forks the helper, prints its pid and waits, as a vitest worker does.
    const middle = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").fork(${JSON.stringify(CHILD_SCRIPT)}, [${JSON.stringify(
          JSON.stringify({ mode: "watch-ref", dir, backend: "poll", ref: true }),
        )}]); c.on("message", () => console.log(c.pid)); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let helper = 0;
    try {
      helper = await new Promise<number>((resolve, reject) => {
        middle.stdout.once("data", (d) => resolve(Number(String(d).trim())));
        middle.once("exit", () => reject(new Error("the parent exited first")));
      });
      middle.kill("SIGKILL");
      // The helper holds the parent's stdout as its own, so the pipe ends only once the helper has exited too (its pid
      // may outlive that, a zombie until reaped). It checks each second.
      const exited = await once(middle.stdout, "end", { signal: AbortSignal.timeout(3000) }).then(
        () => true,
        () => false,
      );
      expect(exited).toBe(true);
    } finally {
      middle.kill("SIGKILL");
      if (helper && alive(helper)) {
        process.kill(helper, "SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
