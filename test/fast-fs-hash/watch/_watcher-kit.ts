import { fork, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { WatchError, Watcher } from "fast-fs-hash";
import { afterEach, beforeEach } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import type { WATCH_BACKENDS } from "./_backends";
import { DEFAULT_BACKEND } from "./_backends";
import { foldLoadSplits, LOOP_BACKENDS } from "./_load-splits";

export const TMP_DIR = tmpRoot("watch");

/** Whether the test folder's volume ignores a name's case (macOS and Windows by default; not Linux, FreeBSD). */
export const CASE_INSENSITIVE = (() => {
  mkdirSync(TMP_DIR, { recursive: true });
  const probe = join(TMP_DIR, "case-probe");
  writeFileSync(probe, "");
  return existsSync(join(TMP_DIR, "CASE-PROBE"));
})();

/** Windows refuses a rename onto an existing folder or folder link (EPERM): steps swapping one in place cannot run. */
export const WINDOWS = process.platform === "win32";

// Poll fast in tests so scans + debounce settle well within the timeout.
// No rule hides a fixture's file: outside a work tree gitignore still skips node_modules.
export const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100, gitignore: false } as const;

let dirSeq = 0;
export const watchers: Watcher[] = [];

/** Fresh test folders before each test of the file calling it, and its watchers closed after. */
export function useWatchFolders(): void {
  beforeEach(() => {
    rmSync(TMP_DIR, { recursive: true, force: true });
    mkdirSync(TMP_DIR, { recursive: true });
  });

  afterEach((ctx) => {
    if (ctx.task.result?.state === "fail") {
      // The watchers a failed or timed-out test left: a swap to poll (an OS limit) or a watcher not watching names it.
      console.error(`watchers: ${JSON.stringify(watchers.map((w) => ({ backend: w.backend, watching: w.watching })))}`);
    }
    for (const w of watchers.splice(0)) {
      void w.close();
    }
    rmSync(TMP_DIR, { recursive: true, force: true });
  });
}

export function freshDir(): string {
  const d = join(TMP_DIR, `d${dirSeq++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

export function toPosix(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

/** `p`'s long spelling on macOS APFS: through the Data volume's mount point, which its firmlinks hide. */
export function firmlinked(p: string): string {
  return `/System/Volumes/Data${realpathSync.native(p)}`;
}

/** Whether this machine has a second spelling of the test folders (macOS APFS with a Data volume). */
export const HAS_FIRMLINK = process.platform === "darwin" && existsSync(firmlinked(TMP_DIR));

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Each collected array's batches as the watcher delivered them, unfolded and never spliced: a failure's evidence. */
const rawBatches = new WeakMap<WatchBatch[], WatchBatch[]>();

/** The batches `collect` received for `batches`, as delivered. */
export function rawOf(batches: WatchBatch[]): WatchBatch[] {
  return rawBatches.get(batches) ?? [];
}

/** A watcher (tracked for teardown), not started, and its batches, those not yet spliced off as one step's: folded
 *  (foldLoadSplits) unless its backend is a loop one. A row reading several steps splices each off at its end. */
export function collect(options: WatchOptions): { w: Watcher; batches: WatchBatch[] } {
  const batches: WatchBatch[] = [];
  const raw: WatchBatch[] = [];
  const w = new Watcher({
    ...options,
    onChange: (b) => {
      raw.push(b);
      batches.push(b);
      if (!LOOP_BACKENDS.includes(w.backend)) {
        batches.splice(0, batches.length, ...foldLoadSplits(batches));
      }
    },
  });
  watchers.push(w);
  rawBatches.set(batches, raw);
  return { w, batches };
}

/** Start a watcher as `collect` makes it, and collect its batches. */
export async function startCollect(options: WatchOptions): Promise<WatchBatch[]> {
  const { w, batches } = collect(options);
  await w.start().flush();
  return batches;
}

export function has(batches: WatchBatch[], path: string, type?: string): boolean {
  const want = toPosix(path);
  return batches.some((b) => b.events.some((e) => e.path === want && (type === undefined || e.type === type)));
}

/** Every event collected (as `collect` folds them), in arrival order, `type path` relative to `dir`, a folder's
 *  ending in `/`. */
export function seenIn(dir: string, batches: WatchBatch[]): string[] {
  return batches.flatMap((b) =>
    b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}${e.isDir ? "/" : ""}`),
  );
}

/** Every event delivered, as `seenIn` spells it, sorted. */
export function netIn(dir: string, batches: WatchBatch[]): string[] {
  return seenIn(dir, batches).sort();
}

/** `p`'s 8.3 short spelling (Windows), or `p` where the volume makes none. */
export function shortPath(p: string): string {
  const r = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${p}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  return r.stdout.trim() || p;
}

/** A WatchError's code; any other error (a listener's throw) by its message. */
export function errorCode(e: Error): string {
  return e instanceof WatchError ? e.code : e.message;
}

export const CHILD_SCRIPT = join(__dirname, "..", "_child-process-helper.mjs");

/** What a group's rows share for one backend. */
export function backendKit(backend: (typeof WATCH_BACKENDS)[number]) {
  const label = backend;
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => ({ backend, ...FAST, ...extra });
  /** Whether the backend scans on a thread of its own, beside JS's own file system calls. */
  const SCANS_BESIDE_JS = ["poll", "windows"].includes(backend === "default" ? DEFAULT_BACKEND : backend);
  /** Whether the backend reads its events on the loop thread, between JS's own calls. */
  const EVENTS_ON_LOOP = LOOP_BACKENDS.includes(backend === "default" ? DEFAULT_BACKEND : backend);

  /** As another program's slower step: the backend handles the events so far before JS's next call, and no root
   *  check runs meanwhile (a loop-thread backend gets two loop turns, the others a held JS thread). */
  async function aMomentLater(): Promise<void> {
    if (EVENTS_ON_LOOP) {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }

  /** Fork a child that starts a watcher, then report whether it exited unprompted. */
  async function childExitsOnItsOwn(watchArgs: Record<string, unknown>): Promise<boolean> {
    const dir = freshDir();
    const child = fork(CHILD_SCRIPT, [JSON.stringify({ mode: "watch-ref", dir, backend, ...watchArgs })]);
    try {
      await new Promise<void>((res, rej) => {
        child.once("message", () => res());
        child.once("exit", () => rej(new Error("child exited before it was ready")));
      });
      // Long enough that a non-keepalive loop has drained many times over.
      const exited = await Promise.race([
        new Promise<boolean>((res) => child.once("exit", () => res(true))),
        sleep(1500).then(() => false),
      ]);
      return exited;
    } finally {
      child.kill();
    }
  }

  return { label, opts, SCANS_BESIDE_JS, EVENTS_ON_LOOP, aMomentLater, childExitsOnItsOwn };
}
