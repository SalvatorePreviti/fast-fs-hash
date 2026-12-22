/**
 * Child Process helper for locking tests.
 *
 * Plain .mjs file so Node.js child_process.fork() can load it directly
 * without any TypeScript transform.
 *
 * Modes:
 *   lock-and-hang: opens a cache (acquiring exclusive lock), sends { acquired: true },
 *                  then waits for a "release" message from the parent to close/dispose
 *                  the cache and send { released: true }. If no release message arrives,
 *                  the process hangs until killed or its parent is gone — the OS releases the lock on exit.
 *   watch-flush: an unref'd watcher with a flush() pending; sends { events } once it resolves.
 *   watch-error-codes: a watcher started and flushed once; prints its error codes as JSON.
 *   watch-close-then-start: a watcher closed and another started at once on the same files; prints the second's
 *                { backend, codes } as JSON.
 *   watch-limit: a watcher past its OS limit; writes files at once and another after a flush(), prints
 *                { codes, backend, events: [by the first flush, by the second], freeFds: [before, after] } as JSON
 *                (freeFds counted with `countFds`);
 *                with `small`, then a second watcher on it: { again: { codes, backend } }.
 *   watch-limit-racy, watch-limit-tracked: kqueue swapping to polling at its limit (each described at its code).
 *   watch-drop: a watcher reporting ready once its baseline is taken; on a message, flush() and send { paths, overflow }.
 *   poll-close-early: polling watchers closed at once or within 3 ms of their start, their walk under way.
 *   poll-threads: a polling watcher's pool threads after a tick and after a flush(); prints { tick, flush } as JSON.
 *   clone-trees: clones `from` to each of `to`, `rounds` times over, all at once; prints how each call ended as JSON.
 *   trim-race: repeatedly trims idle pool threads, waits for self-termination,
 *              then submits fresh work. Used to catch the race where new work
 *              could be stranded while the last idle thread detaches.
 *   ignored-no-descriptor: prints isIgnored of a/b/f, a/f and a/ with no descriptor left, then of a/b/f and
 *     a/f with them back, a/f by a new object.
 *   git-filter-pipe: prints twice the status of the file `name`, under a filter, with no handler of SIGPIPE;
 *                with `closeStderr`, fd 2 closed first.
 *   ignored-here: prints isIgnored of each name against the working directory.
 *   git-calls: calls on a GitRepository of `dir` in turn, each `[method, ...args]`, or `["append", file, text]` to
 *              append to a file between them; prints their answers as JSON, a Buffer as its latin1 text.
 *   watch-ref: starts a watcher and reports ready, then lets the event loop decide.
 *              Whether this process exits on its own is the assertion — keepalive
 *              is only observable in a process the test runner does not hold open.
 */

import { appendFileSync, closeSync, readFileSync } from "node:fs";

import { cloneTree, digestFile, FileHashCache, GitRepository, threadPoolTrim, watch } from "fast-fs-hash";

// The arguments as JSON: the first one, or else stdin, as Linux takes no argument over 128 KiB
const args = JSON.parse(process.argv[2] ?? readFileSync(0, "utf8"));

// A run that dies before its test kills this helper (a timeout, an abort) leaves no watcher or lock behind: a forked
// helper exits once its parent's channel closes. The modes spawned without one end on their own.
if (process.channel) {
  process.on("disconnect", () => process.exit(1));
  if (!process.connected) {
    process.exit(1); // closed while this module loaded
  }
}

if (args.mode === "lock-and-hang") {
  const cache = new FileHashCache({
    cachePath: args.cachePath,
    files: args.files,
    rootPath: args.rootPath,
    version: 1,
  });
  const session = await cache.open();
  // Report the real acquisition result, not a hardcoded true — a lockFailed
  // open must surface as acquired:false so the parent test fails fast.
  process.send({ acquired: session.status !== "lockFailed", disposed: session.disposed });

  // Listen for parent's "release" command to gracefully close the cache
  process.on("message", async (msg) => {
    if (msg === "release") {
      session.close();
      process.send({ released: true });
    }
  });

  // Hang until the parent sends "release", kills this process or is gone.
  setTimeout(() => {}, 2147483647);
}

if (args.mode === "watch-ref") {
  const w = watch({ paths: args.dir, backend: args.backend, ref: args.ref, onChange: () => {} });
  if (args.unrefAfterStart) {
    w.unref();
  }
  process.send({ ready: true });
  process.channel.unref(); // the IPC channel would otherwise hold us open and mask the watcher's ref state
}

if (args.mode === "watch-flush") {
  // An unref'd watcher whose only pending work is a flush(): the barrier alone must keep us alive.
  const events = [];
  const w = watch({
    paths: args.dir,
    backend: args.backend,
    debounceMs: 60_000,
    maxDebounceMs: 60_000,
    onChange: (b) => events.push(...b.events.map((e) => e.path)),
  });
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  await w.flush(); // the baseline taken, while the IPC channel still holds the process
  process.channel.unref();
  writeFileSync(join(args.dir, "a.txt"), "1");
  void w.flush().then(() => process.send({ events }, () => w.close()));
}

if (args.mode === "watch-error-codes") {
  // Starts a watcher, flushes once, prints the error codes it reported as JSON and exits.
  const codes = [];
  const w = watch({ paths: args.paths ?? args.dir, backend: args.backend, onError: (e) => codes.push(e.code) });
  await w.flush();
  void w.close();
  const { writeSync } = await import("node:fs");
  writeSync(1, `${JSON.stringify(codes)}\n`); // fd 1 is open; console.log would need a new fd, and none may be left
}

if (args.mode === "watch-close-await") {
  // close() awaited where only its own teardown can keep the process alive; prints a line after each await.
  await watch({ paths: args.dir, backend: args.backend }).close(); // during the baseline
  console.log("closed while starting");
  const scanning = watch({ paths: args.dir, backend: args.backend, pollIntervalMs: 1 });
  await scanning.flush();
  await new Promise((resolve) => setTimeout(resolve, 20)); // a poll scan of the tree is likely in flight
  await scanning.close();
  console.log("closed while watching");
}

if (args.mode === "watch-close-then-start") {
  // Watcher A closed, then B started on the same files in the same turn, the loop held while B's walk opens them
  // (A's handles cannot finish closing meanwhile); prints B's { backend, codes } as JSON.
  const a = watch({ paths: args.dir, backend: args.backend });
  await a.flush();
  void a.close();
  const codes = [];
  const b = watch({ paths: args.dir, backend: args.backend, onError: (e) => codes.push(e.code) });
  const until = Date.now() + 100;
  while (Date.now() < until) {}
  await b.flush();
  const backend = b.backend;
  void b.close();
  const { writeSync } = await import("node:fs");
  writeSync(1, `${JSON.stringify({ backend, codes })}\n`);
}

if (args.mode === "ignored-here") {
  console.log(JSON.stringify(new GitRepository({ root: args.dir }).isIgnoredSync(args.names)));
}

if (args.mode === "git-calls") {
  const repository = new GitRepository({ root: args.dir });
  const answers = [];
  for (const [method, ...rest] of args.calls) {
    if (method === "append") {
      appendFileSync(rest[0], rest[1]);
    } else {
      answers.push(await repository[method](...rest));
    }
  }
  const text = (key, value) => (value?.type === "Buffer" ? Buffer.from(value.data).toString("latin1") : value);
  console.log(JSON.stringify(answers, text));
}

if (args.mode === "ignored-no-descriptor") {
  const { closeSync, openSync } = await import("node:fs");
  const ignored = (repository, name) => repository.isIgnoredSync([`${args.dir}/${name}`]);
  const repository = new GitRepository({ root: args.dir, revalidate: false });
  ignored(repository, "top"); // the config and the top's rules read
  const fds = [];
  try {
    for (;;) {
      fds.push(openSync("/dev/null", "r"));
    }
  } catch {
    // EMFILE: every descriptor taken
  }
  const answers = ["a/b/f", "a/f", "a/"].map((name) => ignored(repository, name));
  fds.forEach((fd) => closeSync(fd));
  answers.push(ignored(repository, "a/b/f"));
  answers.push(ignored(new GitRepository({ root: args.dir }), "a/f"));
  console.log(JSON.stringify(answers));
}

if (args.mode === "watch-limit") {
  const { closeSync, openSync, renameSync, writeFileSync, writeSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const freeFds = () => {
    if (!args.countFds) {
      return -1; // opening every descriptor the process may hold takes seconds at a high limit
    }
    const fds = [];
    try {
      for (;;) {
        fds.push(openSync("/dev/null", "r"));
      }
    } catch {
      // EMFILE: every descriptor taken
    }
    for (const fd of fds) {
      closeSync(fd);
    }
    return fds.length;
  };
  const before = freeFds();
  const codes = [];
  const events = [];
  const w = watch({
    paths: args.dir,
    backend: args.backend,
    followSymlinks: args.followSymlinks,
    debounceMs: 0,
    onError: (e) => codes.push(e.code),
    onChange: (b) => {
      for (const e of b.events) {
        events.push(`${e.type} ${relative(args.dir, e.path)}`);
      }
    },
  });
  await w.flush(); // the baseline taken: the limit met by its walk
  // Each file moved in whole: one truncated or made empty, then written, may be classified in between (two events).
  for (const name of args.first) {
    writeFileSync(`${args.dir}.first.tmp`, "22");
    renameSync(`${args.dir}.first.tmp`, join(args.dir, name));
  }
  await w.flush();
  const first = events.splice(0);
  writeFileSync(`${args.dir}.second.tmp`, "333");
  renameSync(`${args.dir}.second.tmp`, join(args.dir, args.second));
  await w.flush();
  const result = { codes, backend: w.backend, events: [first, events], freeFds: [before, freeFds()] };
  void w.close();
  if (args.small) {
    const again = [];
    const w2 = watch({ paths: args.small, backend: args.backend, onError: (e) => again.push(e.code) });
    await w2.flush();
    result.again = { codes: again, backend: w2.backend };
    void w2.close();
  }
  writeSync(1, `${JSON.stringify(result)}\n`);
}

// Its baseline holding files within their whole-second mtime's tick: `rewrite` written again keeping size and mtime as
// the swap is reported, `open` left as it is, `closed` read in its tick but swapped after it.
if (args.mode === "watch-limit-racy") {
  const { utimesSync, writeFileSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); // to a tick's edge: the clock is the condition
  const closedS = Math.ceil((Date.now() - 2500) / 1000); // whole seconds: a 3 s tick (HFS+, FAT)
  await sleep(closedS * 1000 + 2500 - Date.now()); // closed.txt read 0.5 s before its tick ends, before the swap
  const openS = Math.ceil(Date.now() / 1000) + 1; // within the tick still at the swap (no later than now + tick)
  const stamp = (name, content, s) => {
    writeFileSync(join(args.dir, name), content);
    utimesSync(join(args.dir, name), s, s);
  };
  for (const name of args.rewrite) {
    stamp(name, "aa", openS);
  }
  stamp("open.txt", "aa", openS);
  stamp("closed.txt", "aa", closedS);
  const codes = [];
  const updated = new Set();
  const w = watch({
    paths: args.dir,
    backend: "kqueue",
    debounceMs: 0,
    onError: (e) => {
      codes.push(e.code);
      for (const name of args.rewrite) {
        stamp(name, "bb", openS); // as the poll taking over may be reading it
      }
    },
    onChange: (b) => {
      for (const e of b.events) {
        if (e.type === "update") {
          updated.add(relative(args.dir, e.path));
        }
      }
    },
  });
  await w.flush();
  const baselineAt = Date.now();
  await sleep(closedS * 1000 + 3100 - Date.now());
  for (let i = 0; i < args.past; ++i) {
    // Past the limit: the swap. Empty, so made in one step: a scan between a creation and its write tells an update.
    writeFileSync(join(args.dir, `n${i}.txt`), "");
  }
  await w.flush(); // the poll's first scan, reading the rewrites after them or before
  await w.flush(); // a scan after them
  const inTick = { closed: baselineAt < (closedS + 3) * 1000, open: Date.now() < (openS + 3) * 1000 };
  await w.close();
  console.log(JSON.stringify({ inTick, codes, backend: w.backend, updated: [...updated].sort() }));
}

// A gitTracked watcher of a repository that tracks x.txt and an empty .gitignore, with a .gitignore rewrite unread at
// the swap, then the tracked file and an untracked one it names written.
if (args.mode === "watch-limit-tracked") {
  const fs = await import("node:fs");
  const writeFileSync = fs.writeFileSync;
  const { join, relative } = await import("node:path");
  const codes = [];
  const events = [];
  const w = watch({
    paths: args.dir,
    backend: "kqueue",
    gitTracked: true,
    debounceMs: 0,
    onError: (e) => codes.push(e.code),
    onChange: (b) => {
      for (const e of b.events) {
        events.push(`${e.type} ${relative(args.dir, e.path)}`);
      }
    },
  });
  await w.flush();
  for (let i = 0; i < args.past; ++i) {
    writeFileSync(join(args.dir, `n${i}.txt`), "1");
  }
  const flushed = w.flush(); // its read of the events meets the limit
  writeFileSync(join(args.dir, ".gitignore"), "x.txt\ny.txt\n"); // queued, unread at the swap: the rules move
  await flushed;
  await w.flush();
  writeFileSync(join(args.dir, "x.txt"), "22");
  writeFileSync(join(args.dir, "y.txt"), "1"); // untracked, ignored by the new rules
  await w.flush();
  await w.close();
  console.log(JSON.stringify({ codes, backend: w.backend, xy: events.filter((e) => / [xy]\.txt$/.test(e)) }));
}

if (args.mode === "watch-drop") {
  // Reports ready; on "flush" awaits flush() and replies with the distinct paths delivered and any overflow.
  const paths = new Set();
  let overflow = false;
  const w = watch({
    paths: args.dir,
    debounceMs: 60_000,
    maxDebounceMs: 60_000,
    onChange: (b) => {
      overflow ||= b.overflow;
      for (const e of b.events) {
        paths.add(e.path);
      }
    },
  });
  process.on("message", async () => {
    await w.flush();
    process.send({ paths: paths.size, overflow }, () => w.close());
  });
  await w.flush(); // ready once the baseline is taken: a change before it is part of it, not an event
  process.send("ready");
}

if (args.mode === "poll-close-early") {
  for (let i = 0; i < args.rounds; ++i) {
    const w = watch({
      paths: args.dir,
      backend: "poll",
      pollIntervalMs: 60_000,
      gitignore: false,
      followSymlinks: true,
    });
    if (i % 4 !== 0) {
      // real wait: a walk shows nothing of how far it is
      await new Promise((resolve) => setTimeout(resolve, i % 4));
    }
    await w.close();
  }
}

if (args.mode === "poll-threads") {
  const childProcess = await import("node:child_process");
  const { promises, readdirSync, writeFileSync, writeSync } = await import("node:fs");
  await promises.stat(args.dir); // libuv's own threads are there before the first count
  const threads = () =>
    process.platform === "linux"
      ? readdirSync("/proc/self/task").length
      : childProcess
          .spawnSync("ps", ["-M", "-p", String(process.pid)], { encoding: "utf8" })
          .stdout.trim()
          .split("\n").length;
  const before = threads();
  let ticked;
  const w = watch({
    paths: args.dir,
    backend: "poll",
    pollIntervalMs: 20,
    debounceMs: 0,
    gitignore: false,
    ref: true,
    followSymlinks: args.follow,
    onChange: () => ticked?.(),
  });
  await w.flush();
  // The start's threads end, then a file made is a tick's to report. An idle thread stays 15 s: one a tick started is
  // still there when counted.
  while (threads() > before + 1) {
    threadPoolTrim();
    // real wait: a thread's end raises no event
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => {
    ticked = resolve;
    writeFileSync(`${args.dir}/new.txt`, "1");
  });
  const tick = threads() - before;
  await w.flush();
  const flush = threads() - before;
  void w.close();
  writeSync(1, `${JSON.stringify({ tick, flush })}\n`);
}

if (args.mode === "git-filter-pipe") {
  // Node ignores the signal, until a listener is taken off: then it ends the process
  const ignore = () => {};
  process.on("SIGPIPE", ignore);
  process.off("SIGPIPE", ignore);
  if (args.closeStderr) {
    closeSync(2);
  }
  const repository = new GitRepository({ root: args.dir });
  const file = [`${args.dir}/${args.name}`];
  console.log(JSON.stringify([repository.statusSync(file), await repository.status(file)]));
}

if (args.mode === "clone-trees") {
  const ends = [];
  for (let round = 0; round < args.rounds; ++round) {
    const calls = args.to.map((to) => cloneTree(args.from, to, args.options));
    ends.push(...(await Promise.allSettled(calls)).map((call) => call.reason?.code ?? "copied"));
  }
  console.log(JSON.stringify(ends));
}

if (args.mode === "trim-race") {
  const iterations = args.iterations ?? 200;
  const pauseMs = args.pauseMs ?? 5;
  const waveSize = args.waveSize ?? 3;
  const expectedHex = (await digestFile(args.filePath)).toString("hex");

  for (let i = 0; i < iterations; i++) {
    threadPoolTrim();
    await new Promise((resolve) => setTimeout(resolve, pauseMs));

    const digests = await Promise.all(
      Array.from({ length: waveSize }, () => digestFile(args.filePath).then((buf) => buf.toString("hex"))),
    );

    for (const digest of digests) {
      if (digest !== expectedHex) {
        throw new Error(`trim-race digest mismatch at iteration ${i}`);
      }
    }
  }

  process.send({ ok: true, iterations });
}
