/**
 * Tests that fast-fs-hash works correctly inside Node.js Worker Threads.
 *
 * The native addon uses N-API (context-aware), so each Worker Thread gets
 * its own module instance. This test verifies:
 *   1. The native binding loads and initializes in a Worker Thread.
 *   2. Hashing produces correct results (matching main-thread values).
 *   3. Multiple Workers can hash concurrently without interference.
 */

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { constants, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { digestBuffer, digestFilesParallel, FileHashCache, XxHash128Stream } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

//  - Known values (same as xxhash128.test.ts)

const H_HELLO_WORLD = "df8d09e93f874900a99b8775cc15b6c7";
const H_HELLO_WORLD_LF = "eefac9d87100cd1336b2e733a5484425";

//  - Fixtures

const FIXTURES_DIR = tmpRoot("fixtures-worker-threads");
const fileA = () => path.join(FIXTURES_DIR, "a.txt");

const WORKER_SCRIPT = path.resolve(import.meta.dirname, "_worker-thread-helper.mjs");

beforeAll(async () => {
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURES_DIR, { recursive: true });
  writeFileSync(fileA(), "hello world\n");
});

afterAll(() => {
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
});

//  - Helper to run code in a Worker Thread

interface WorkerResult {
  hashHex: string;
  fileHashHex: string;
  impl: string;
}

interface WorkerBulkResult {
  hex: string;
}

function runInWorker(fixturesDir: string): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SCRIPT, {
      workerData: { mode: "basic", fixturesDir },
    });
    worker.on("message", (msg: WorkerResult) => {
      resolve(msg);
      void worker.terminate();
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
  });
}

function runBulkInWorker(fixturesDir: string, fileCount: number): Promise<WorkerBulkResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SCRIPT, {
      workerData: { mode: "bulk", fixturesDir, fileCount },
    });
    worker.on("message", (msg: WorkerBulkResult) => {
      resolve(msg);
      void worker.terminate();
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
  });
}

//  - Tests

describe("Worker Threads", () => {
  it("should produce correct hashes in a Worker Thread", async () => {
    const result = await runInWorker(FIXTURES_DIR);

    expect(result.hashHex).toBe(H_HELLO_WORLD);
    expect(result.fileHashHex).toBe(H_HELLO_WORLD_LF);
  });

  it("should produce correct hashes in the main thread (baseline)", async () => {
    const h1 = new XxHash128Stream();
    h1.addBuffer(Buffer.from("hello world"));
    expect(h1.digest().toString("hex")).toBe(H_HELLO_WORLD);

    const h2 = new XxHash128Stream();
    await h2.addFile(fileA());
    expect(h2.digest().toString("hex")).toBe(H_HELLO_WORLD_LF);
  });

  it("should work with multiple concurrent Workers", async () => {
    const WORKERS = 4;
    const results = await Promise.all(Array.from({ length: WORKERS }, () => runInWorker(FIXTURES_DIR)));

    for (const result of results) {
      expect(result.hashHex).toBe(H_HELLO_WORLD);
      expect(result.fileHashHex).toBe(H_HELLO_WORLD_LF);
    }
  });

  it("should work with concurrent bulk hashing across Workers and main thread", async () => {
    // All threads (main + workers) doing addFilesParallel simultaneously.
    const WORKERS = 4;

    const workerPromises = Array.from({ length: WORKERS }, () => runBulkInWorker(FIXTURES_DIR, 50));

    // Also do it on the main thread concurrently
    const files = Array.from({ length: 50 }, () => fileA());
    const mainPromise = digestFilesParallel(files).then((buf) => buf.toString("hex"));

    const [mainHex, ...workerResults] = await Promise.all([mainPromise, ...workerPromises]);

    // All should produce the same digest (same files, same order, same seed)
    for (const result of workerResults) {
      expect(result.hex).toBe(mainHex);
    }
  });

  // Each worker's pool is its own, so it starts with no thread: the first call has the one the next would wait for.
  describe("a call made while another keeps its thread", () => {
    const start = (mode: string, data: Record<string, unknown>) =>
      new Worker(WORKER_SCRIPT, { workerData: { mode, ...data } });

    it.each([
      ["one waitUnlocked waits", 1],
      ["a waitUnlocked for each CPU waits", Math.min(availableParallelism(), 31)], // the pool has at most 32 threads
    ])(
      "a cache's write frees the lock %s for",
      async (_name, waits) => {
        const cachePath = path.join(FIXTURES_DIR, `beside-lock-${waits}.cache`);
        const worker = start("write-beside-wait", { cachePath, files: [fileA()], rootPath: FIXTURES_DIR, waits });
        onTestFinished(() => void worker.terminate());
        expect(await once(worker, "message")).toEqual([{ written: true, unlocked: true }]);
      },
      10_000,
    );

    const makeFifo = (name: string) => {
      const fifo = path.join(FIXTURES_DIR, name);
      execFileSync("mkfifo", [fifo]);
      return fifo;
    };

    // A thread still reading its FIFO would keep a terminated worker from ending: each test ends the FIFO first.
    it.skipIf(process.platform === "win32")(
      "completes beside the digest of a large file still being read",
      async () => {
        const fifo = makeFifo("beside-digest.fifo");
        const worker = start("find-beside", { held: "digest", fifo, find: "a.txt" });
        const found = once(worker, "message");
        const end = await open(fifo, "w");
        onTestFinished(async () => {
          await end.close();
          await worker.terminate();
        });
        const content = Buffer.alloc(128 * 1024, 7);
        await end.writeFile(content);
        expect(await found).toEqual([{ found: fileA() }]);
        const held = once(worker, "message");
        await end.close();
        expect(await held).toEqual([{ held: digestBuffer(content).toString("hex") }]);
      },
      10_000,
    );

    for (const [name, walks] of [
      ["a walk", 1],
      ["three walks", 3],
      ["more walks than run at once", 5],
    ] as const) {
      const atOnce = Math.min(walks, 3);
      // The pool has at most a thread per CPU, two at least, and the find needs one more than the walks at once.
      it.skipIf(process.platform === "win32" || (availableParallelism() <= atOnce && atOnce > 1))(
        `completes beside ${name} whose snapshot is not there to read yet`,
        async () => {
          const fifos = Array.from({ length: walks }, (_, i) => makeFifo(`beside-walk-${walks}-${i}.fifo`));
          const worker = start("find-beside", { held: "events", fifo: fifos[0], fifos, find: "a.txt" });
          onTestFinished(async () => {
            const left = await Promise.all(fifos.map((fifo) => open(fifo, "r+")));
            const ended = worker.terminate();
            await Promise.all(left.map((end) => end.close()));
            await ended;
          });
          expect(await once(worker, "message")).toEqual([{ found: fileA() }]);

          // The walks over the limit have not opened theirs: without a reader, open() fails with ENXIO.
          for (const fifo of fifos.slice(atOnce)) {
            expect(() => openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)).toThrow("ENXIO");
          }

          const held = once(worker, "message");
          const ends = await Promise.all(fifos.map((fifo) => open(fifo, "w"))); // lets each walk go on
          await Promise.all(ends.map((end) => end.close()));
          expect(await held).toEqual([{ held: Array.from({ length: walks }, () => ["a.txt"]) }]);
        },
        10_000,
      );
    }
  });

  // - Cross-thread FileHashCache lock serialization
  //
  // Regression test for the worker_threads correctness bug:
  //   POSIX fcntl byte-range locks are PER-PROCESS — two threads in the same
  //   process can both "acquire" the lock simultaneously and corrupt the cache.
  //   We use flock(2) on POSIX (and LockFileEx on Windows), both of which are
  //   per-OFD / per-handle, so two open() calls in the same process get
  //   independent OFDs and serialize correctly.
  //
  // This test would have silently passed against the old fcntl impl while
  // racing both holders into the same critical section.

  describe("FileHashCache lock serialization across threads", () => {
    function lockInWorker(cachePath: string, files: string[], rootPath: string) {
      return new Promise<{ worker: Worker; acquired: boolean }>((resolve, reject) => {
        const worker = new Worker(WORKER_SCRIPT, {
          workerData: { mode: "lock-then-release", cachePath, files, rootPath },
        });
        let settled = false;
        worker.once("message", (msg: { acquired: boolean }) => {
          settled = true;
          resolve({ worker, acquired: msg.acquired });
        });
        worker.on("error", (err) => {
          settled = true;
          reject(err);
        });
        worker.on("exit", (code) => {
          // Exit before the "acquired" message ⇒ crash under load. Settle now
          // with a clear error instead of hanging to the test timeout.
          if (!settled) {
            settled = true;
            reject(new Error(`lock worker exited before acquiring (code=${code})`));
          }
        });
      });
    }

    function releaseAndTerminate(worker: Worker): Promise<void> {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        const onMsg = (msg: { released?: boolean }) => {
          if (msg.released) {
            worker.removeListener("message", onMsg);
            void worker.terminate().then(finish, finish);
          }
        };
        worker.on("message", onMsg);
        // If the worker exits or errors before confirming release, don't hang.
        worker.on("exit", finish);
        worker.on("error", finish);
        worker.postMessage("release");
      });
    }

    it("main thread observes lockFailed while a worker holds the lock", async () => {
      const cp = path.join(FIXTURES_DIR, "thread-serialize-1.cache");
      const files = [fileA()];

      const { worker, acquired } = await lockInWorker(cp, files, FIXTURES_DIR);
      try {
        expect(acquired).toBe(true);

        // While the worker holds the lock, a non-blocking try from the main
        // thread MUST observe lockFailed. With the old per-process fcntl
        // impl, the kernel would silently grant the lock to the main thread
        // and we'd race two writers.
        const cache = new FileHashCache({
          cachePath: cp,
          files,
          rootPath: FIXTURES_DIR,
          version: 1,
          lockTimeoutMs: 0,
        });
        using s = await cache.open();
        expect(s.status).toBe("lockFailed");
      } finally {
        await releaseAndTerminate(worker);
      }

      // After release, the main thread can take the lock normally.
      const cache2 = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURES_DIR, version: 1 });
      using s2 = await cache2.open();
      expect(s2.status).not.toBe("lockFailed");
    }, 30_000);

    it("FileHashCache.isLocked sees a lock held by a sibling worker", async () => {
      const cp = path.join(FIXTURES_DIR, "thread-serialize-2.cache");
      const files = [fileA()];

      const { worker, acquired } = await lockInWorker(cp, files, FIXTURES_DIR);
      try {
        expect(acquired).toBe(true);
        // The static checker uses a fresh OFD; flock(LOCK_EX|LOCK_NB) should
        // fail because the worker's OFD already holds the lock.
        expect(FileHashCache.isLocked(cp)).toBe(true);
      } finally {
        await releaseAndTerminate(worker);
      }

      expect(FileHashCache.isLocked(cp)).toBe(false);
    }, 30_000);

    it("main-thread open blocks until the worker releases (default timeout)", async () => {
      const cp = path.join(FIXTURES_DIR, "thread-serialize-3.cache");
      const files = [fileA()];

      const { worker, acquired } = await lockInWorker(cp, files, FIXTURES_DIR);
      expect(acquired).toBe(true);

      // Default lockTimeoutMs = -1: blocks until the worker releases.
      const cache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURES_DIR, version: 1 });
      const openPromise = cache.open();

      // Give the open() a moment — it must NOT have resolved yet, because
      // the worker still holds the lock.
      let resolvedEarly = false;
      const guard = openPromise.then(
        () => {
          resolvedEarly = true;
        },
        () => {
          resolvedEarly = true;
        },
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(resolvedEarly).toBe(false);

      // Now release. open() should resolve.
      await releaseAndTerminate(worker);
      const session = await openPromise;
      await guard;
      expect(session.status).not.toBe("lockFailed");
      session.close();
    }, 30_000);
  });
});
