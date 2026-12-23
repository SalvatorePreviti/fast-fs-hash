/**
 * Worker Thread helper for worker-threads.test.ts.
 *
 * Plain .mjs file so Node.js Worker Threads can load it directly
 * without any TypeScript transform. Imports from the built dist
 * (fast-fs-hash package via workspace resolution).
 *
 * Guarded by isMainThread — does nothing when imported outside a Worker.
 */

import { isMainThread, parentPort, workerData } from "node:worker_threads";

if (!isMainThread && parentPort && workerData) {
  const path = await import("node:path");
  const { digestFilesParallel, FileHashCache, GitRepository, XxHash128Stream } = await import("fast-fs-hash");

  if (workerData.mode === "basic") {
    const h1 = new XxHash128Stream();
    h1.addBuffer(Buffer.from("hello world"));
    const hashHex = h1.digest().toString("hex");

    const h2 = new XxHash128Stream();
    const filePath = path.join(workerData.fixturesDir, "a.txt");
    await h2.addFile(filePath);
    const fileHashHex = h2.digest().toString("hex");

    parentPort.postMessage({ hashHex, fileHashHex });
  } else if (workerData.mode === "git-repository") {
    const repository = new GitRepository({ root: workerData.root, env: workerData.env });
    const [status] = await repository.status([path.join(workerData.root, "f.txt")]);
    const info = await repository.info();
    // Each one that ends starts the next: calls are under way whenever the parent stops this thread
    const again = () => void repository.untracked().then(again);
    for (let i = 0; i < workerData.calls; ++i) {
      again();
    }
    parentPort.postMessage([info, status]);
  } else if (workerData.mode === "git-objects") {
    // Reads the objects of a repository the parent keeps too, then holds them until terminated.
    const repository = new GitRepository({ root: workerData.root, env: workerData.env });
    let read = null;
    for (let i = 0; i < 3; ++i) {
      repository.logSync({ limit: 1 });
      read = repository.readSync([workerData.blob]).map((object) => object && object.data.toString());
    }
    parentPort.postMessage(read);
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "git-reset") {
    // Resets a work tree by a filter that ends only with this thread.
    await new GitRepository({ root: workerData.root, env: workerData.env, filters: true }).resetWorkTree(
      workerData.tree,
    );
  } else if (workerData.mode === "git-work-tree") {
    // Reads the work tree of a repository the parent keeps too, then holds it until terminated.
    const repository = new GitRepository({ root: workerData.root, env: workerData.env });
    let read = null;
    for (let i = 0; i < 3; ++i) {
      read = [
        repository.statusSync([`${workerData.root}/a`]),
        repository.isIgnoredSync([`${workerData.root}/sub/x.log`, `${workerData.root}/sub/x.txt`]),
      ];
    }
    parentPort.postMessage(read);
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "git-ignored-kept") {
    // A revalidate: false repository's answers, given again at each message of the parent.
    const repository = new GitRepository({ root: workerData.root, env: workerData.env, revalidate: false });
    const answer = () => parentPort.postMessage(repository.isIgnoredSync(workerData.asked));
    parentPort.on("message", answer);
    answer();
  } else if (workerData.mode === "git-config") {
    // A config value read by a revalidating object on a path the parent keeps too, then held until terminated.
    const repository = new GitRepository({ root: workerData.root, env: workerData.env });
    parentPort.postMessage(repository.configSync()?.find(([key]) => key === workerData.key)?.[1]);
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "git-told") {
    // What this thread's V8 is told of one walk of a repository: what its objects store keeps, kept by another thread
    // Read with the garbage collected, as the answer's own buffer is told of too
    const module = await import("node:module");
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc");
    const binding = module.createRequire(import.meta.url)(workerData.node);
    const external = async () => {
      for (let i = 0; i < 3; ++i) {
        collect();
        await new Promise((resolve) => setImmediate(resolve));
      }
      return binding.externalMemoryForTests();
    };
    const before = await external();
    const repository = new GitRepository({ root: workerData.root, env: workerData.env });
    const walked = repository.logSync({ from: workerData.from }).length;
    parentPort.postMessage([walked, (await external()) - before]);
  } else if (workerData.mode === "git-told-config") {
    // What this thread's V8 is told of the config two objects here read, of a state the main thread holds too
    const module = await import("node:module");
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc");
    const binding = module.createRequire(import.meta.url)(workerData.node);
    const external = async () => {
      for (let i = 0; i < 3; ++i) {
        collect();
        await new Promise((resolve) => setImmediate(resolve));
      }
      return binding.externalMemoryForTests();
    };
    const before = await external();
    const held = [0, 1].map(() => new GitRepository({ root: workerData.root, env: workerData.env }));
    for (const repository of held) {
      repository.configSync();
    }
    parentPort.postMessage((await external()) - before);
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "lock-file") {
    // Holds the lock `hold` and waits for `wait`, or blocks for `block`; until terminated, or `flag`, an Int32Array, is
    // set. With `until`, a lock file: once this process waits in it, removes or renames a file, then frees `hold`.
    const { LockFile } = await import("fast-fs-hash");
    const { path: file, hold, wait, block, maxHeldMs, flag, until, removes, renames } = workerData;
    const locks = new LockFile(file);
    if (block) {
      locks.lockSync(block, { onWait: () => parentPort.postMessage("blocking") });
    }
    const lock = locks.tryLock(hold, { maxHeldMs });
    const abort = new AbortController();
    if (wait) {
      void locks.lock(wait, { signal: abort.signal, orState: true });
    }
    parentPort.postMessage(lock.state);
    if (flag) {
      Atomics.wait(flag, 0, 0);
      Atomics.wait(flag, 0, 1, 20); // real wait: nothing tells that the one that set it blocks by now
      abort.abort();
      lock.release();
    }
    if (until) {
      const fs = await import("node:fs");
      const its = new LockFile(until);
      while (!its.waits(process.pid)) {
        // real wait: a wait tells nobody that it began
        await new Promise((done) => setTimeout(done, 1));
      }
      if (removes) {
        fs.rmSync(removes);
      } else if (renames) {
        fs.renameSync(...renames);
      }
      lock.release();
    }
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "lock-and-hang") {
    const cache = new FileHashCache({
      cachePath: workerData.cachePath,
      files: workerData.files,
      rootPath: workerData.rootPath,
      version: 1,
    });
    const session = await cache.open();
    parentPort.postMessage({ acquired: true, disposed: session.disposed });
    // Hang forever — parent will terminate() us. setTimeout avoids vitest's unsettled-await warning.
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "lock-then-release") {
    // Acquire the lock, signal "ready", then wait for a "release" message and
    // close the session. Used to verify cross-thread (OFD) lock serialization.
    const cache = new FileHashCache({
      cachePath: workerData.cachePath,
      files: workerData.files,
      rootPath: workerData.rootPath,
      version: 1,
    });
    const session = await cache.open();
    parentPort.postMessage({ acquired: true });
    parentPort.on("message", (msg) => {
      if (msg === "release") {
        session.close();
        parentPort.postMessage({ released: true });
        // Let parent close us via terminate() after it observes the release.
      }
    });
  } else if (workerData.mode === "bulk") {
    const filePath = path.join(workerData.fixturesDir, "a.txt");
    const files = Array.from({ length: workerData.fileCount }, () => filePath);
    const aggregate = await digestFilesParallel(files);
    parentPort.postMessage({ hex: aggregate.toString("hex") });
  } else if (workerData.mode === "dir-stats") {
    // Terminated with its walks running.
    const { dirStats } = await import("fast-fs-hash");
    for (let i = 0; i < 3; i++) {
      void dirStats(workerData.dir, { recursive: true, diskBytes: true });
    }
    parentPort.postMessage({ walking: true });
    setTimeout(() => {}, 2147483647);
  } else if (workerData.mode === "swap") {
    // Puts `b` in the place of `a` and back, until terminated.
    const { renameSync } = await import("node:fs");
    const { a, b, swaps } = workerData;
    const aside = `${b}-aside`;
    for (;;) {
      renameSync(a, aside);
      renameSync(b, a);
      Atomics.add(swaps, 0, 1);
      renameSync(a, b);
      renameSync(aside, a);
    }
  } else if (workerData.mode === "snapshot-events") {
    // getWatchEventsSince under this worker's own process.env (a Worker's `env` option).
    const { getWatchEventsSince } = await import("fast-fs-hash");
    const batch = await getWatchEventsSince(workerData.dir, path.join(workerData.dir, "..", "none.snap"));
    parentPort.postMessage({
      paths: batch.events
        .map((e) => path.relative(workerData.dir, e.path))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    });
  } else if (workerData.mode === "write-beside-wait") {
    const { cachePath, files, rootPath, waits } = workerData;
    const session = await new FileHashCache({ cachePath, files, rootPath, version: 1 }).open();
    const unlocked = Array.from({ length: waits }, () => FileHashCache.waitUnlocked(cachePath));
    const written = await session.write();
    parentPort.postMessage({ written, unlocked: (await Promise.all(unlocked)).every(Boolean) });
  } else if (workerData.mode === "find-beside") {
    // `held` keeps a thread until the parent ends what it reads from `fifo`, or one for each of `fifos`; the find is
    // asked after it.
    const { digestFile, findNearestFile, getWatchEventsSince } = await import("fast-fs-hash");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { held, fifo, fifos, find } = workerData;
    let keeping;
    if (held === "digest") {
      keeping = digestFile(fifo).then((digest) => digest.toString("hex"));
    } else {
      const root = `${fifo}.root`;
      mkdirSync(root);
      writeFileSync(path.join(root, "a.txt"), "1");
      const changed = async (snapshot) =>
        (await getWatchEventsSince(root, snapshot)).events.map((e) => path.relative(root, e.path));
      keeping = Promise.all(fifos.map(changed));
    }
    parentPort.postMessage({ found: (await findNearestFile(fifo, find))?.path });
    parentPort.postMessage({ held: await keeping });
  } else if (workerData.mode === "watch-teardown") {
    // A flush() still pending when the parent terminates us: the env tears down with the barrier open.
    // The first listener call never settles, and the flush asked after it waits on it, whatever the backend's speed.
    const { Watcher } = await import("fast-fs-hash");
    const { writeFileSync } = await import("node:fs");
    let called;
    const busy = new Promise((r) => (called = r));
    const w = new Watcher({
      paths: workerData.dir,
      backend: workerData.backend,
      debounceMs: 1,
      maxDebounceMs: 1,
      ref: true, // alive until terminated, whether or not the barrier is still open
      onChange: () => {
        called();
        return new Promise(() => {});
      },
    });
    await w.start().flush();
    writeFileSync(path.join(workerData.dir, "a.txt"), "1");
    await busy;
    writeFileSync(path.join(workerData.dir, "b.txt"), "1");
    void w.flush();
    parentPort.postMessage({ asked: true });
  } else if (workerData.mode === "watch-close-teardown") {
    // Terminated with close() pending: the loop never runs the close callbacks that would resolve it.
    const { Watcher } = await import("fast-fs-hash");
    const w = new Watcher({ paths: workerData.dir, backend: workerData.backend, onChange: () => {} });
    await w.start().flush();
    void w.close();
    parentPort.postMessage({ closing: true });
    for (;;) {
      // busy until terminate()
    }
  } else if (workerData.mode === "watch-start-teardown") {
    // Terminated before this thread's event loop takes start()'s result: it never yields to the loop again.
    const { Watcher } = await import("fast-fs-hash");
    const w = new Watcher({ paths: workerData.dir, backend: workerData.backend, onChange: () => {} });
    w.start();
    parentPort.postMessage({ started: true });
    for (;;) {
      // busy until terminate()
    }
  }
}
