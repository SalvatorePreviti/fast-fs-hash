import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";

import {
  digestFile,
  type FileLock,
  FileLockError,
  type FileLockWaitOptions,
  LockFile,
  type LockKey,
} from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const HELPER = resolve(import.meta.dirname, "../_child-process-helper.mjs");
const WORKER = new URL("../_worker-thread-helper.mjs", import.meta.url);

const ROOT = tmpRoot("lock-file");
const PATH = join(ROOT, "locks");
const NONE = process.platform === "win32" || process.platform === "freebsd";

/** Two keys of one slot, found by a search: other versions of the library must keep them so. */
const ONE_SLOT = ["key-798904", "key-2149511"] as const;

let locks: LockFile;
/** The same file by a hard link, so opened apart: what it holds is another process's to `locks`. */
let other: LockFile;

let keys = 0;
const newKey = (): string => `key ${++keys}`;
// real wait: used where no event tells of what is waited for, or that nothing happens is what is shown
const nap = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  symlinkSync(ROOT, join(ROOT, "link"));
  writeFileSync(PATH, "");
  locks = new LockFile(PATH);
  other = apart(PATH, "other");
});

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** The lock file at `path`, opened apart by a hard link of this name. */
function apart(path: string, name: string): LockFile {
  linkSync(path, join(ROOT, name));
  return new LockFile(join(ROOT, name));
}

/** Its fifth descriptor is a pipe we hold until the test ends, which Node would close with the child were it stdin. */
function child(args: object): ChildProcess {
  const process = fork(HELPER, [JSON.stringify(args)], { stdio: ["ignore", "inherit", "inherit", "ipc", "pipe"] });
  onTestFinished(async () => {
    process.stdio[4]?.destroy();
    if (process.exitCode === null && process.signalCode === null) {
      process.kill("SIGKILL");
      await once(process, "exit");
    }
  });
  return process;
}

const message = async (from: ChildProcess | Worker): Promise<unknown> => (await once(from, "message"))[0];

function worker(args: object): Worker {
  const thread = new Worker(WORKER, { workerData: { mode: "lock-file", path: PATH, ...args } });
  onTestFinished(async () => {
    await thread.terminate();
  });
  return thread;
}

/** For a worker: once raised, it gives up what it holds and waits for, 20 ms later. */
const newFlag = (): Int32Array => new Int32Array(new SharedArrayBuffer(4));

function raise(flag: Int32Array): void {
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
}

/** Blocks the thread until `ms` have passed: the timers due meanwhile run before anything else that is. */
function spin(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}

/** What a take of the key answers now, by this thread and as another process; nothing is kept. */
function look(key: LockKey): string[] {
  return [locks, other].map((file) => {
    const lock = file.tryLock(key);
    lock.release();
    return lock.state;
  });
}

/** What a call that ends without the lock throws, as [code, state, message, cause], the last left out where the error
 *  has none; empty when it throws nothing. */
async function refusal(call: () => unknown): Promise<unknown[]> {
  try {
    await call();
    return [];
  } catch (error) {
    if (!(error instanceof FileLockError)) {
      throw error;
    }
    return [error.code, error.state, error.message, ...("cause" in error ? [error.cause] : [])];
  }
}

/** For a call to answer the state in place of throwing. */
const orState = true;

const FREE = ["released", "released"];
const TAKEN = ["busy", "busy"];

describe.runIf(NONE)("LockFile where the system has no such locks", () => {
  it("is unavailable, and says so", async () => {
    const answers = [
      locks.tryLock("a"),
      await locks.lock("a", { orState }),
      locks.lockSync("a", { orState }),
      await locks.lockAll(["a"], { orState }),
    ];
    expect(answers.map((lock) => [lock.state, lock.error?.code])).toEqual(Array(4).fill(["unavailable", "ENOTSUP"]));
    expect(await refusal(() => locks.lock("a"))).toMatchObject([
      "ENOTSUP",
      "unavailable",
      expect.any(String),
      { code: "ENOTSUP" },
    ]);
    expect([locks.holder("a"), locks.waits(process.pid)]).toEqual([null, false]);
  });
});

describe.skipIf(NONE)("LockFile", () => {
  it("has one holder a key, until it releases, a second release freeing nobody else's", () => {
    const [a, b] = [newKey(), newKey()];
    const first = locks.tryLock(a);
    expect([first.state, first.error, look(a), look(b)]).toEqual(["held", null, TAKEN, FREE]);
    first.release();
    const second = other.tryLock(a);
    first.release();
    expect([first.state, second.state, look(a)]).toEqual(["released", "held", TAKEN]);
    second[Symbol.dispose]();
    expect([second.state, look(a)]).toEqual(["released", FREE]);
  });

  it("is shared by those that ask so, and by none while another waits for it alone", async () => {
    const key = newKey();
    const shared = { shared: true };
    const readers = [locks.tryLock(key, shared), locks.tryLock(key, shared), other.tryLock(key, shared)];
    expect([...readers.map((lock) => lock.state), ...look(key)]).toEqual(["held", "held", "held", ...TAKEN]);
    const order: string[] = [];
    const told = (name: string) => (lock: { release(): void }) => {
      order.push(name);
      return lock;
    };
    const alone = locks.lock(key).then(told("alone"));
    const late = [1, 2].map(() => locks.lock(key, shared).then(told("late")));
    expect(locks.tryLock(key, shared).state).toBe("busy");
    for (const lock of readers) {
      expect(order).toEqual([]);
      lock.release();
      await nap(0);
    }
    (await alone).release();
    const both = await Promise.all(late); // held together, or this never ends
    expect([order, look(key)]).toEqual([["alone", "late", "late"], TAKEN]);
    for (const lock of both) {
      lock.release();
    }
    expect(look(key)).toEqual(FREE);
  });

  it("serves its waiters in the order they asked", async () => {
    const key = newKey();
    const first = locks.tryLock(key);
    const order: number[] = [];
    const waits = Array.from({ length: 200 }, async (_, i) => {
      const lock = await locks.lock(key);
      order.push(i);
      lock.release();
    });
    first.release();
    await Promise.all(waits);
    expect([order, look(key)]).toEqual([Array.from({ length: 200 }, (_, i) => i), FREE]);
  });

  it("waits with no pool thread, one thread more in all and no processor time", async () => {
    const [here, there] = [newKey(), newKey()];
    const held = [locks.tryLock(here), other.tryLock(there)];
    const threads = (): number =>
      process.platform === "linux"
        ? Number(/^Threads:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1])
        : spawnSync("ps", ["-M", "-p", String(process.pid)], { encoding: "utf8" })
            .stdout.trim()
            .split("\n").length;
    await digestFile(HELPER); // the pool's own thread is there before the first count
    const before = threads();
    const waits = Array.from({ length: 1000 }, (_, i) => locks.lock(i % 2 === 0 ? here : there));
    await digestFile(HELPER);
    expect(threads() - before).toBeLessThanOrEqual(1);
    const from = process.cpuUsage();
    await nap(60); // real wait: that nothing runs is what is measured
    const { user, system } = process.cpuUsage(from);
    expect(user + system).toBeLessThan(40_000);
    for (const lock of held) {
      lock.release();
    }
    for (const wait of waits) {
      (await wait).release();
    }
    expect([look(here), look(there)]).toEqual([FREE, FREE]);
  });

  describe("a wait for another process's lock", () => {
    it("ends as the lock is freed", async () => {
      const key = newKey();
      // Were it to look now and then, the turns would take longer than a test may
      for (let turn = 0; turn < 20; ++turn) {
        const held = other.tryLock(key);
        const wait = locks.lock(key);
        await nap(1);
        held.release();
        const lock = await wait;
        expect([lock.state, look(key)]).toEqual(["held", TAKEN]);
        lock.release();
      }
    });

    it("ends though the waiters here never stop asking", async () => {
      const key = newKey();
      let stop = false;
      const loop = async (): Promise<void> => {
        while (!stop) {
          (await locks.lock(key)).release();
        }
      };
      const loops = [loop(), loop(), loop()];
      const lock = await other.lock(key);
      stop = true;
      lock.release();
      await Promise.all(loops);
      expect([lock.state, look(key)]).toEqual(["released", FREE]);
    });

    it("tells its pid, keeps the process alive, and takes the lock it leaves by its end", async () => {
      const key = newKey();
      let held = locks.tryLock(key);
      const waiting = child({ mode: "lock-file", path: PATH, key, maxHeldMs: 600_000 });
      expect(await message(waiting)).toEqual({ pid: process.pid });
      for (let lost = 0; lost < 5 && held.state === "held"; ++lost) {
        held.release();
        held = locks.tryLock(key); // most often before the one that waits
      }
      held.release();
      expect(await message(waiting)).toEqual({ state: "held" });
      const next = locks.lock(key);
      const [code] = await once(waiting, "exit"); // by itself: neither a held lock nor its time keeps it
      const lock = await next;
      expect([code, lock.state, look(key)]).toEqual([0, "held", TAKEN]);
      lock.release();
    });

    it("ends when that process is killed, though a child it started lives on", async () => {
      const key = newKey();
      const holder = child({ mode: "lock-file-parent", path: PATH, key });
      const started = Number(await message(holder));
      const pids: (number | null)[] = [];
      const wait = locks.lock(key, { onWait: (pid) => pids.push(pid) });
      holder.kill("SIGKILL");
      const lock = await wait;
      expect([lock.state, pids]).toEqual(["held", [holder.pid]]);
      expect(process.kill(started, 0)).toBe(true); // it ends with our pipe
      lock.release();
    });
  });

  describe("timeoutMs", () => {
    it("ends the wait, never the lock", async () => {
      for (const holder of [locks, other]) {
        const key = newKey();
        const held = holder.tryLock(key);
        const forever = [undefined, -1, Number.NaN, 2 ** 31].map((timeoutMs) => locks.lock(key, { timeoutMs }));
        const timed = [
          await locks.lock(key, { timeoutMs: 0, orState }),
          await locks.lock(key, { timeoutMs: 5, orState }),
        ];
        expect([held.state, ...timed.map((lock) => lock.state), ...look(key)]).toEqual([
          "held",
          "busy",
          "busy",
          ...TAKEN,
        ]);
        held.release();
        for (const wait of forever) {
          const lock = await wait;
          expect(lock.state).toBe("held");
          lock.release();
        }
        expect(look(key)).toEqual(FREE);
      }
    });

    it("comes too late for a lock granted before it", async () => {
      const key = newKey();
      const held = locks.tryLock(key);
      const wait = locks.lock(key, { timeoutMs: 1 });
      spin(5);
      held.release(); // granted now, told after the timer that is due
      const lock = await wait;
      expect([lock.state, look(key)]).toEqual(["held", TAKEN]);
      lock.release();
      expect(look(key)).toEqual(FREE);
    });
  });

  describe("signal", () => {
    it("ends the wait and holds nothing: before, while waiting, and as the lock is granted", async () => {
      const reason = new Error("enough");
      const key = newKey();
      const refused = ["ABORT_ERR", "busy", `cannot lock '${key}': its wait was aborted`, reason];
      const before = { signal: AbortSignal.abort(reason), onWait: () => expect.unreachable() };
      expect(await refusal(() => locks.lock(key, before))).toEqual(refused);
      expect(await refusal(() => locks.lockAll([key], before))).toEqual(refused);
      const none = `cannot lock '${PATH}': its wait was aborted`;
      expect(await refusal(() => locks.lockAll([], before))).toEqual(["ABORT_ERR", "busy", none, reason]);
      expect([(await locks.lock(key, { ...before, orState })).state, look(key)]).toEqual(["busy", FREE]);
      for (const holder of [locks, other]) {
        for (const when of ["waiting", "before the grant", "after the grant"]) {
          const abort = new AbortController();
          const held = holder.tryLock(key);
          const wait = locks.lock(key, { signal: abort.signal });
          if (when === "after the grant") {
            held.release();
          }
          abort.abort(reason);
          if (when === "before the grant") {
            held.release();
          }
          expect(await refusal(() => wait)).toEqual(refused);
          held.release();
          expect(look(key)).toEqual(FREE);
        }
      }
    });
  });

  describe("onWait", () => {
    it("is called once, before a wait, and its throw ends the call", async () => {
      const key = newKey();
      const calls: (number | null)[] = [];
      const options: FileLockWaitOptions = { onWait: (pid) => calls.push(pid) };
      const held = await locks.lock(key, options);
      expect(calls).toEqual([]);
      const wait = locks.lock(key, options);
      await locks.lock(key, { ...options, timeoutMs: 0, orState });
      expect(calls).toEqual([process.pid]);
      const thrown = new Error("no");
      const throws = (): never => {
        throw thrown;
      };
      await expect(locks.lock(key, { onWait: throws })).rejects.toBe(thrown);
      const abort = new AbortController();
      const aborts = { signal: abort.signal, onWait: () => abort.abort(thrown) };
      expect((await refusal(() => locks.lock(key, aborts)))[0]).toBe("ABORT_ERR");
      held.release();
      (await wait).release();
      expect(look(key)).toEqual(FREE);
    });
  });

  describe("maxHeldMs", () => {
    it("frees the lock at its end, for the next to take", async () => {
      const key = newKey();
      const held = [locks.tryLock(key, { maxHeldMs: 5 })];
      held.push(await locks.lock(key, { maxHeldMs: 5 }));
      const last = await locks.lock(key);
      for (const lock of held) {
        lock.release(); // too late: it is another's
      }
      expect([...held.map((lock) => lock.state), last.state, ...look(key)]).toEqual([
        "expired",
        "expired",
        "held",
        ...TAKEN,
      ]);
      last.release();
    });

    it("never ends during the holder's turn, nor after a release, nor with no limit given", async () => {
      const key = newKey();
      const held = locks.tryLock(key, { maxHeldMs: 1 });
      spin(5);
      expect([held.state, look(key)]).toEqual(["held", TAKEN]);
      held.release();
      const next = [-1, Number.NaN, 2 ** 31].map((maxHeldMs) => locks.tryLock(newKey(), { maxHeldMs }));
      await nap(5); // past every time given, by a timer set after them
      expect([held.state, ...next.map((lock) => lock.state)]).toEqual(["released", "held", "held", "held"]);
      for (const lock of next) {
        lock.release();
      }
    });
  });

  describe("run", () => {
    it("calls with the lock, and frees it however the call ends", async () => {
      const key = newKey();
      const seen: unknown[] = [];
      const error = new Error("fn");
      const value = await locks.run(key, async (lock) => {
        await nap(0);
        seen.push(lock.state, look(key));
        return 7;
      });
      seen.push(look(key));
      const thrown = await locks
        .run(key, undefined, () => {
          throw error;
        })
        .catch((reason: unknown) => reason);
      expect([value, thrown, seen, look(key)]).toEqual([7, error, ["held", TAKEN, FREE], FREE]);
    });

    it("throws where it has no lock, the call not made; or makes it for the caller to decide", async () => {
      const key = newKey();
      const held = locks.tryLock(key);
      const none = new LockFile(join(PATH, "locks"));
      const never = (): never => expect.unreachable();
      expect((await refusal(() => locks.run(key, { timeoutMs: 1 }, never)))[0]).toBe("ETIMEDOUT");
      expect((await refusal(() => none.run(key, never)))[0]).toBe("ENOTDIR");
      expect(await locks.run(key, { timeoutMs: 1, orState }, (lock) => lock.state)).toBe("busy");
      expect(await none.run(key, { orState }, (lock) => lock.state)).toBe("unavailable");
      expect(held.state).toBe("held");
      held.release();
      // @ts-expect-error deliberate wrong call
      await expect(locks.run(key, {})).rejects.toThrow(TypeError);
    });
  });

  describe("lockSync", () => {
    it("blocks until the lock is free, ahead of this thread's own waits", async () => {
      const key = newKey();
      const flag = newFlag();
      expect(await message(worker({ hold: key, flag }))).toBe("held");
      const wait = locks.lock(key);
      const pids: (number | null)[] = [];
      const onWait = (pid: number | null): void => {
        pids.push(pid);
        raise(flag); // the holder's time begins here: freed before, the lock is the earlier wait's
      };
      const lock = locks.lockSync(key, { timeoutMs: 2000, onWait });
      expect([lock.state, pids, look(key)]).toEqual(["held", [process.pid], TAKEN]);
      lock.release();
      const next = await wait;
      expect(next.state).toBe("held");
      next.release();
      expect(look(key)).toEqual(FREE);
    });

    it("is busy after timeoutMs, and at once for a lock of its own thread", async () => {
      const key = newKey();
      const held = other.tryLock(key);
      const started = performance.now();
      expect(locks.lockSync(key, { timeoutMs: 0, orState }).state).toBe("busy");
      expect(await refusal(() => locks.lockSync(key, { timeoutMs: 70 }))).toEqual([
        "ETIMEDOUT",
        "busy",
        `cannot lock '${key}': another still has it after 70 ms`,
      ]);
      expect(performance.now() - started).toBeGreaterThanOrEqual(70);
      held.release();
      expect(look(key)).toEqual(FREE); // the wait left nothing behind

      const own = locks.lockSync(key);
      let waits = 0;
      expect(await refusal(() => locks.lockSync(key, { onWait: () => ++waits }))).toEqual([
        "EDEADLK",
        "busy",
        `cannot lock '${key}': this thread has it already`,
      ]);
      expect((await refusal(() => locks.lockSync(key, { timeoutMs: 0 })))[0]).toBe("EDEADLK");
      expect([own.state, waits]).toEqual(["held", 0]);
      own.release();

      const theirs = other.tryLock(key);
      let taken: FileLock | undefined;
      const takes = (): void => {
        theirs.release();
        taken = locks.tryLock(key);
      };
      expect((await refusal(() => locks.lockSync(key, { onWait: takes })))[0]).toBe("EDEADLK");
      expect(taken?.state).toBe("held");
      taken?.release();

      const linked = new LockFile(join(ROOT, "link", "locks")).lockSync(key);
      expect(locks.lockSync(key, { timeoutMs: 1000, onWait: () => ++waits, orState }).state).toBe("busy");
      expect([linked.state, waits]).toEqual(["held", 0]);
      linked.release();
    });

    it("is busy after its wait, though this thread's own earlier wait gets the lock as it ends", async () => {
      const key = newKey();
      const held = other.tryLock(key, { shared: true });
      const flag = newFlag();
      const thread = worker({ hold: newKey(), wait: key, flag });
      expect(await message(thread)).toBe("held");
      const earlier = locks.lock(key, { shared: true }); // behind the thread's, which gives up once we block
      const started = performance.now();
      const [code] = await refusal(() => locks.lockSync(key, { timeoutMs: 100, onWait: () => raise(flag) }));
      // At once only where this thread was so slow to block that the other's wait had ended
      expect(code).toBe(performance.now() - started < 100 ? "EDEADLK" : "ETIMEDOUT");
      await thread.terminate();
      (await earlier).release();
      held.release();
      expect(look(key)).toEqual(FREE);
    });

    it("ends at once where its wait goes to a file its own thread has the lock in", async () => {
      const link = join(ROOT, "own");
      symlinkSync(join(ROOT, "own from"), link);
      symlinkSync(join(ROOT, "own to"), `${link} new`);
      const [from, to] = [join(ROOT, "own from", "locks"), join(ROOT, "own to", "locks")];
      new LockFile(from).tryLock("a").release(); // makes its folder too
      linkSync(from, `${from} apart`);
      const own = new LockFile(to).tryLock("a");
      const at = join(link, "locks");
      const thread = worker({ path: `${from} apart`, hold: "a", until: at, renames: [`${link} new`, link] });
      expect(await message(thread)).toBe("held");
      expect((await refusal(() => new LockFile(at).lockSync("a", { timeoutMs: 3000 })))[0]).toBe("EDEADLK");
      expect(own.state).toBe("held");
      own.release();
    });

    it("leaves nothing when its code is cut and the thread lives on: no wait, nor a lock granted meanwhile", async () => {
      const [key, next] = [newKey(), newKey()];
      /** Whether a wait for the key was cut: false when it had the lock first, freed again then. */
      const cut = (): boolean => {
        try {
          runInNewContext("take()", { take: () => locks.lockSync(key).release() }, { timeout: 5 });
          return false;
        } catch (error) {
          expect(String(error)).toMatch(/timed out/);
          return true;
        }
      };
      const held = [other.tryLock(key), other.tryLock(next)];
      expect(cut()).toBe(true);
      held[0]?.release();
      expect(locks.lockSync(next, { timeoutMs: 5, orState }).state).toBe("busy");
      expect([held[1]?.state, look(key)]).toEqual(["held", FREE]);
      held[1]?.release();

      do {
        // The holder's end is to come between the cut and lockSync's next look for one: a slow cut comes after it
        expect(await message(worker({ hold: key, maxHeldMs: 20 }))).toBe("held");
      } while (!cut());
      const lock = await locks.lock(key, { timeoutMs: 1000 });
      expect(lock.state).toBe("held");
      lock.release();
      expect(look(key)).toEqual(FREE);
    });
  });

  describe("lockAll", () => {
    it("has them all or none, two keys of one lock taken once", async () => {
      const [a, b] = [newKey(), newKey()];
      const all = await locks.lockAll([a, ...ONE_SLOT, b, a]);
      expect([all.state, ...[a, b, ...ONE_SLOT].map(look)]).toEqual(["held", TAKEN, TAKEN, TAKEN, TAKEN]);
      all.release();
      expect([a, b, ...ONE_SLOT].map(look)).toEqual([FREE, FREE, FREE, FREE]);

      const expiring = await locks.lockAll([a, b], { maxHeldMs: 1 });
      const after = [await locks.lock(a), await locks.lock(b)];
      expect([expiring.state, ...after.map((lock) => lock.state)]).toEqual(["expired", "held", "held"]);
      for (const lock of after) {
        lock.release();
      }

      for (const [taken, free] of [
        [a, b],
        [b, a],
      ]) {
        const held = locks.tryLock(taken);
        const reason = new Error("enough");
        const abort = new AbortController();
        const aborted = locks.lockAll([a, b], { signal: abort.signal });
        abort.abort(reason);
        expect((await refusal(() => aborted))[3]).toBe(reason);
        const calls: (number | null)[] = [];
        const busy = [
          await locks.lockAll([a, b], { timeoutMs: 5, onWait: (pid) => calls.push(pid), orState }),
          await locks.lockAll([a, b], { timeoutMs: 0, orState }),
        ];
        const states = busy.map((lock) => lock.state);
        expect([...states, calls, look(free), look(taken)]).toEqual(["busy", "busy", [process.pid], FREE, TAKEN]);
        const told = `cannot lock '${taken}': another still has it after 0 ms`;
        expect((await refusal(() => locks.lockAll([a, b], { timeoutMs: 0 })))[2]).toBe(told);
        expect(look(free)).toEqual(FREE);
        held.release();
      }
      const none = await locks.lockAll([]);
      expect([none.state, look(a), look(b)]).toEqual(["held", FREE, FREE]);
    });

    it("waits timeoutMs for them all, not for each", async () => {
      const pair = [newKey(), newKey()];
      for (const first of pair) {
        const held = pair.map((key) => locks.tryLock(key));
        const all = locks.lockAll(pair, { timeoutMs: 30, orState });
        spin(35);
        held[pair.indexOf(first)]?.release(); // when it is the one waited for: granted, with no time left for the other
        expect(await Promise.race([all.then((lock) => lock.state), nap(25)])).toBe("busy");
        for (const lock of held) {
          lock.release();
        }
        expect((await all).state).toBe("busy");
      }
      expect(pair.map(look)).toEqual([FREE, FREE]);
    });

    it("takes them in one order, so that two callers never deadlock", async () => {
      const [a, b] = [newKey(), newKey()];
      const held = [locks.tryLock(a), locks.tryLock(b)];
      const calls = [
        [a, b],
        [b, a],
      ].map(async (pair) => {
        const all = await locks.lockAll(pair);
        await nap(0);
        all.release();
        return all.state;
      });
      for (const lock of held.reverse()) {
        lock.release();
        await nap(0);
      }
      expect([await Promise.all(calls), look(a), look(b)]).toEqual([["released", "released"], FREE, FREE]);
    });
  });

  it("frees what a worker held or waited for as it ends, and nothing else", async () => {
    const [its, ours, blocking] = [newKey(), newKey(), newKey()];
    const held = [locks.tryLock(ours), locks.tryLock(blocking)];
    const thread = worker({ hold: its, wait: ours });
    expect(await message(thread)).toBe("held");
    const wait = locks.lock(its);
    const blocked = worker({ block: blocking });
    expect(await message(blocked)).toBe("blocking");
    await thread.terminate();
    await nap(5); // into the native wait, which its message was sent before
    await blocked.terminate();
    const lock = await wait;
    expect([lock.state, ...held.map((one) => one.state), look(ours)]).toEqual(["held", "held", "held", TAKEN]);
    for (const one of [lock, ...held]) {
      one.release();
    }
    expect([its, ours, blocking].map(look)).toEqual([FREE, FREE, FREE]);
  });

  it("is one lock for a path under every spelling of its folder, no file made there", async () => {
    const folder = join(ROOT, "paths");
    mkdirSync(join(folder, "in"), { recursive: true });
    symlinkSync(folder, join(ROOT, "paths link"));
    symlinkSync(join(folder, "in"), join(ROOT, "paths in"));
    const { dev, ino } = statSync(folder, { bigint: true });
    const at = { path: join(folder, "work.lock") };
    const spellings: LockKey[] = [
      at,
      { path: join(ROOT, "paths link", "work.lock") },
      { path: relative(process.cwd(), at.path) },
      { path: `${ROOT}/paths in/../work.lock` }, // the system goes to the link's folder first
      `${dev}:${ino}/work.lock`, // part of the format: other versions must agree
    ];
    const takes = [() => locks.tryLock(at), () => locks.lock(at), () => locks.lockSync(at), () => locks.lockAll([at])];
    for (const take of takes) {
      const held = await take();
      expect([held.state, spellings.map(look)]).toEqual(["held", spellings.map(() => TAKEN)]);
      expect([look({ path: join(folder, "Work.lock") }), look({ path: join(ROOT, "work.lock") })]).toEqual([
        FREE,
        FREE,
      ]);
      held.release();
    }
    expect([await locks.run(at, (lock) => lock.state), look(at), readdirSync(folder)]).toEqual(["held", FREE, ["in"]]);
    const whole = locks.tryLock({ path: folder });
    const named = ["paths/", "paths/.", "paths in/.."].map((name) => look({ path: `${ROOT}/${name}` }));
    expect([whole.state, named]).toEqual(["held", [TAKEN, TAKEN, TAKEN]]);
    whole.release();
    const gone = { path: join(folder, "gone", "work.lock") };
    const refused = [
      locks.tryLock(gone),
      await locks.lock(gone, { orState }),
      locks.lockSync(gone, { orState }),
      await locks.lockAll(["a", gone], { orState }),
    ];
    expect(refused.map((lock) => [lock.state, lock.error?.code, lock.error?.path])).toEqual(
      Array(4).fill(["unavailable", "ENOENT", join(folder, "gone")]),
    );
    const [error] = refused.map((lock) => lock.error);
    const thrown = await refusal(() => locks.lock(gone));
    expect(thrown).toEqual(["ENOENT", "unavailable", `cannot lock '${gone.path}': ${error?.message}`, error]);
    expect([look("a"), locks.holder(gone)]).toEqual([FREE, null]);
    // @ts-expect-error deliberate wrong type
    expect(() => locks.tryLock({ path: 5 })).toThrow(TypeError);
    expect(() => locks.tryLock({ path: "a/\0/b" })).toThrow(TypeError);
  });

  it("is another lock for a path whose folder was made anew: the first goes with the folder", () => {
    const [folder, moved] = [join(ROOT, "rebuilt"), join(ROOT, "rebuilt before")];
    const at = { path: join(folder, "output") };
    mkdirSync(folder);
    const held = locks.tryLock(at);
    renameSync(folder, moved);
    expect(locks.tryLock(at).error?.code).toBe("ENOENT");
    mkdirSync(folder);
    expect([held.state, look(at), look({ path: join(moved, "output") })]).toEqual(["held", FREE, TAKEN]);
    held.release();
  });

  describe("holder", () => {
    it("tells another process's pid, taking nothing and making no file, whatever this one opened before", async () => {
      const [key, path] = [newKey(), join(ROOT, "held elsewhere")];
      const file = new LockFile(path);
      expect([file.holder(key), existsSync(path)]).toEqual([null, false]);
      const holder = child({ mode: "lock-file-parent", path, key });
      await message(holder);
      expect([file.holder(key), file.holder(newKey())]).toEqual([holder.pid, null]);
      renameSync(path, `${path} old`);
      writeFileSync(path, "");
      const next = child({ mode: "lock-file-parent", path, key });
      await message(next);
      expect(file.holder(key)).toBe(next.pid);
      next.kill("SIGKILL");
      (await file.lock(key)).release();
      expect(file.holder(key)).toBe(null);
    });

    it("tells this process's own, by whichever thread, LockFile or file name it has the lock", async () => {
      const [key, its] = [newKey(), newKey()];
      const linked = new LockFile(join(ROOT, "link", "locks"));
      for (const holder of [locks, linked, other]) {
        const held = [holder.tryLock(key, { shared: true }), holder.tryLock(key, { shared: true })];
        expect([locks.holder(key), linked.holder(key), other.holder(key)]).toEqual(Array(3).fill(process.pid));
        held.forEach((lock) => lock.release());
        expect(locks.holder(key)).toBe(null);
      }
      expect(await message(worker({ hold: its }))).toBe("held");
      expect(locks.holder(its)).toBe(process.pid);

      const path = join(ROOT, "held and lost");
      const mine = new LockFile(path);
      const held = mine.tryLock(key);
      const theirs = apart(path, "held and lost apart").tryLock(its);
      rmSync(path);
      expect([mine.holder(key), mine.holder(its), existsSync(path)]).toEqual([process.pid, process.pid, false]);
      expect(new LockFile(path).holder(its)).toBe(process.pid); // the path's file, by any LockFile of this process
      theirs.release();
      held.release();
      expect(new LockFile(ROOT).holder(key)).toBe(null); // no lock file can be there
    });
  });

  describe("waits", () => {
    /** Until another file name's look, so the kernel's, finds `pid` waiting: a wait tells nobody that it began. */
    const seen = async (pid: number): Promise<void> => {
      while (!other.waits(pid)) {
        await nap(1);
      }
    };

    it("tells of a process that waits, by any call, until its last wait ends", async () => {
      const waits = (): boolean[] => [locks, other].map((file) => file.waits(process.pid));
      const [a, b] = [newKey(), newKey()];
      const held = [locks.tryLock(a), other.tryLock(b)];
      const abort = new AbortController();
      expect(waits()).toEqual([false, false]);
      const all = locks.lockAll([b, newKey()]);
      const aborted = locks.lock(a, { signal: abort.signal }).catch(() => {});
      expect(waits()).toEqual([true, true]);
      abort.abort();
      await aborted;
      expect(waits()).toEqual([true, true]);
      held[1]?.release();
      (await all).release();
      expect(waits()).toEqual([false, false]);
      const again = other.tryLock(b);
      locks.lockSync(b, { timeoutMs: 1, orState });
      await locks.lock(b, { timeoutMs: 1, orState });
      expect(() => runInNewContext("f()", { f: () => locks.lockSync(b) }, { timeout: 5 })).toThrow(/timed out/);
      expect(waits()).toEqual([false, false]);
      again.release();
      held[0]?.release();
    });

    it("tells of a thread that blocks, and of another process until it is killed", async () => {
      const key = newKey();
      const held = locks.tryLock(key);
      const blocked = worker({ block: key });
      await seen(process.pid);
      await blocked.terminate();
      expect(other.waits(process.pid)).toBe(false);
      const waiting = child({ mode: "lock-file", path: PATH, key });
      const pid = Number(waiting.pid);
      await seen(pid);
      expect([locks.waits(pid), locks.holder(key)]).toEqual([true, process.pid]);
      waiting.kill("SIGKILL");
      await once(waiting, "exit");
      expect(locks.waits(pid)).toBe(false);
      held.release();
    });
  });

  it("holds two keys of one slot as one lock", () => {
    const [a, b] = ONE_SLOT;
    const held = locks.tryLock(a);
    expect([look(a), look(b)]).toEqual([TAKEN, TAKEN]);
    held.release();
    expect([look(a), look(b)]).toEqual([FREE, FREE]);
  });

  it("ends the wait whose time is over, not one of another copy of the module", async () => {
    const copies: LockFile[] = [];
    for (let copy = 0; copy < 2; ++copy) {
      vi.resetModules();
      const module = await import("fast-fs-hash");
      copies.push(new module.LockFile(PATH));
    }
    expect(copies[0]?.constructor).not.toBe(copies[1]?.constructor);
    const key = newKey();
    const held = locks.tryLock(key);
    const waits = copies.map((copy, i) => copy.lock(key, { timeoutMs: i === 0 ? -1 : 5, orState }));
    expect((await waits[1])?.state).toBe("busy");
    held.release();
    const lock = await waits[0];
    expect(lock?.state).toBe("held");
    lock?.release();
    expect(look(key)).toEqual(FREE);
  });

  describe("the file its path names no more", () => {
    const folder = (): string => join(ROOT, "gone");
    const path = (): string => join(folder(), "locks");

    it.each<[string, () => void]>([
      ["deleted", () => rmSync(path())],
      ["moved", () => renameSync(path(), join(folder(), "old"))],
      [
        "replaced, a hard link of it left",
        () => {
          rmSync(join(folder(), "kept"), { force: true });
          linkSync(path(), join(folder(), "kept"));
          writeFileSync(join(folder(), "new"), "");
          renameSync(join(folder(), "new"), path());
        },
      ],
      [
        "moved with its folder",
        () => {
          renameSync(folder(), join(ROOT, "old"));
          mkdirSync(folder());
        },
      ],
    ])("%s: is made anew, once nothing here is held in the old one", async (how, go) => {
      mkdirSync(folder());
      onTestFinished(() => {
        for (const name of ["gone", "old"]) {
          rmSync(join(ROOT, name), { recursive: true, force: true });
        }
      });
      const mine = new LockFile(path());
      mine.tryLock("a").release();
      go();
      const held = mine.tryLock("a");
      expect([held.state, existsSync(path())]).toEqual(["held", true]);
      const theirs = apart(path(), `${how} 1`);
      expect(theirs.tryLock("a").state).toBe("busy");

      const waits = [mine.lock("a"), mine.lock("a")];
      rmSync(join(ROOT, "old"), { recursive: true, force: true });
      go();
      const refused = [mine.tryLock("b"), await mine.lock("b", { orState })];
      expect(refused.map((lock) => [lock.state, lock.error?.code])).toEqual(Array(2).fill(["unavailable", "ENOENT"]));
      held.release();
      const next = await waits[0];
      expect([next?.state, apart(path(), `${how} 2`).tryLock("a").state]).toEqual(["held", "busy"]);
      next?.release();
      (await waits[1])?.release();
    });

    it.each<[string, (file: LockFile) => FileLock | Promise<FileLock>]>([
      ["lock", (file) => file.lock("a", { timeoutMs: 3000 })],
      ["lockSync", (file) => file.lockSync("a", { timeoutMs: 3000 })],
      ["lockAll", (file) => file.lockAll(["a"], { timeoutMs: 3000 })],
    ])("deleted during a wait by %s: the wait goes on in the new one", async (how, call) => {
      const at = join(ROOT, `waits ${how}`);
      const file = new LockFile(at);
      file.tryLock("a").release();
      linkSync(at, `${at} apart`);
      expect(await message(worker({ path: `${at} apart`, hold: "a", until: at, removes: at }))).toBe("held");
      const lock = await call(file);
      const theirs = apart(at, `waits ${how} new`);
      expect([lock.state, theirs.tryLock("a").state, theirs.waits(process.pid)]).toEqual(["held", "busy", false]);
      lock.release();
    });

    it("replaced during a wait: the new one tells it, and the wait ends there", async () => {
      const at = join(ROOT, "told on");
      const file = new LockFile(at);
      file.tryLock("a").release();
      const old = apart(at, "told on 1");
      const first = old.tryLock("a");
      const wait = file.lock("a");
      expect(old.waits(process.pid)).toBe(true);
      // Its lock taken before it is there: the wait may look at any moment, and would have a free one
      writeFileSync(`${at} new`, "");
      const next = apart(`${at} new`, "told on 2");
      const second = next.tryLock("a");
      renameSync(`${at} new`, at);
      first.release();
      let ended = false;
      const end = (): void => {
        ended = true;
      };
      wait.then(end, end);
      while (!ended && !next.waits(process.pid)) {
        await nap(1); // the wait moves on another thread, and tells nobody
      }
      expect([file.waits(process.pid), old.waits(process.pid)]).toEqual([true, false]);
      second.release();
      const lock = await wait;
      expect([lock.state, next.tryLock("a").state, next.waits(process.pid)]).toEqual(["held", "busy", false]);
      lock.release();
    });

    it("as its folder's link leads elsewhere: a take and a wait go there", async () => {
      const links = ["", 1, 2, 3].map((n) => join(ROOT, `leads${n}`));
      const [here, there] = ["here", "there"].map((name) => {
        mkdirSync(join(ROOT, name));
        writeFileSync(join(ROOT, name, "locks"), "");
        return apart(join(ROOT, name, "locks"), `${name} apart`);
      });
      const lead = (to: string): void => {
        for (const link of links) {
          // By a rename: a wait that looks between a removal and a new link finds no folder
          symlinkSync(join(ROOT, to), `${link}.new`);
          renameSync(`${link}.new`, link);
        }
      };
      lead("here");
      const mine = new LockFile(join(ROOT, "leads", "locks"));
      const others = links.slice(1).map((link) => new LockFile(join(link, "locks")));
      const old = here?.tryLock("a");
      const taken = there?.tryLock("a");
      const waits = [mine.lock("a"), ...[mine, ...others].map((each) => each.lock("a", { timeoutMs: 40, orState }))];
      const waiting = (): (boolean | undefined)[] => [here, there].map((file) => file?.waits(process.pid));
      expect(waiting()).toEqual([true, false]);
      lead("there");
      old?.release();
      while (!there?.waits(process.pid)) {
        await nap(1); // the wait moves on another thread, and tells nobody
      }
      expect(waiting()).toEqual([false, true]);
      const ended = (await Promise.all(waits.slice(1))).map((each) => each.state);
      expect([...ended, mine.tryLock("a").state]).toEqual(Array(5).fill("busy"));
      taken?.release();
      const lock = await waits[0];
      expect([lock?.state, there?.tryLock("a").state]).toEqual(["held", "busy"]);
      lock?.release();
      expect(waiting()).toEqual([false, false]);
    });
  });

  it("makes the folders its file lacks, closed to other users", () => {
    const [above, folder] = [join(ROOT, "made"), join(ROOT, "made", "deep")];
    const made = new LockFile(join(folder, "locks"));
    expect([made.holder("a"), existsSync(above)]).toEqual([null, false]);
    const lock = made.tryLock("a");
    expect([lock.state, ...[above, folder].map((path) => statSync(path).mode & 0o777)]).toEqual(["held", 0o700, 0o700]);
    lock.release();
  });

  it("is unavailable, never busy, where no lock can be had, and throws for a wrong call alone", async () => {
    const at = (path: string) => new LockFile(path);
    const under = join(PATH, "locks"); // below a file
    const errors = [
      at(under).tryLock("a"),
      await at(under).lock("a", { orState }),
      at(under).lockSync("a", { orState }),
      await at(under).lockAll(["a", "b"], { orState }),
      at(ROOT).tryLock("a"),
    ].map((lock) => [lock.state, lock.error?.code, lock.error?.syscall, lock.error?.path]);
    expect(errors).toEqual([
      ...Array(4).fill(["unavailable", "ENOTDIR", "lock", under]),
      ["unavailable", "EISDIR", "lock", ROOT],
    ]);
    for (const call of [() => at(under).lock("a"), () => at(under).lockSync("a"), () => at(under).lockAll(["a"])]) {
      expect(await refusal(call)).toEqual([
        "ENOTDIR",
        "unavailable",
        `cannot lock 'a': ENOTDIR: not a directory, lock '${under}'`,
        expect.objectContaining({ code: "ENOTDIR", path: under }),
      ]);
    }
    // @ts-expect-error deliberate wrong type
    expect(() => new LockFile(5)).toThrow(TypeError);
    expect(() => new LockFile("a\0b")).toThrow(TypeError);
  });

  it.each([null, undefined, 5])("throws a TypeError for the key %s, by any call", async (key) => {
    // @ts-expect-error deliberate wrong type
    const wrong: LockKey = key;
    const free = newKey();
    const calls = [
      () => locks.tryLock(wrong),
      () => locks.lock(wrong, { orState }),
      () => locks.lockSync(wrong, { orState }),
      () => locks.lockAll([free, wrong], { orState }),
      () => locks.run(wrong, { orState }, (lock) => lock.state),
      () => locks.holder(wrong),
    ];
    for (const call of calls) {
      await expect((async () => call())()).rejects.toThrow(TypeError);
    }
    expect(look(free)).toEqual(FREE);
  });

  describe("under processes killed at any moment", () => {
    interface Marks {
      takes: number;
      torn: number;
    }

    /** Processes that take one key and write their pid in a file while they hold it. */
    function hammer(name: string, locked: boolean): { marks(): Marks; start(): ChildProcess; takeovers(): number[] } {
      const dir = join(ROOT, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "marks"), new Float64Array(4));
      writeFileSync(join(dir, "takeovers"), "");
      return {
        start: () => child({ mode: "lock-file-hammer", path: PATH, dir, locked }),
        marks: () => {
          const marks = readFileSync(join(dir, "marks"));
          return { takes: marks.readDoubleLE(0), torn: marks.readDoubleLE(24) };
        },
        takeovers: () => readFileSync(join(dir, "takeovers"), "utf8").split("\n").filter(Boolean).map(Number),
      };
    }

    it("never has two holders, nor a lock left by the dead", async () => {
      const bench = hammer("killed", true);
      const running = [bench.start(), bench.start(), bench.start()];
      const killed = new Set<number | undefined>();
      const advance = async (by: number): Promise<void> => {
        for (const goal = bench.marks().takes + by; bench.marks().takes < goal;) {
          await nap(1); // a take tells nobody but the file
        }
      };
      await advance(100);
      for (let kill = 0; kill < 9; ++kill) {
        const victim = running.shift();
        killed.add(victim?.pid);
        victim?.kill("SIGKILL");
        running.push(bench.start());
        await advance(50); // by those left: a lock lost with the dead would stop them
      }
      for (const one of running) {
        killed.add(one.pid);
        one.kill("SIGKILL");
      }
      await Promise.all(running.map((one) => once(one, "exit")));
      expect([bench.marks().torn, bench.takeovers().filter((pid) => !killed.has(pid))]).toEqual([0, []]);
    });

    it("the same without the lock has two holders", async () => {
      const bench = hammer("unlocked", false);
      bench.start();
      bench.start();
      let torn = 0; // read once: with no lock the other may write its older 0 over it
      while (torn === 0) {
        await nap(1);
        torn = bench.marks().torn;
      }
      expect(torn).toBeGreaterThan(0);
    });
  });
});
