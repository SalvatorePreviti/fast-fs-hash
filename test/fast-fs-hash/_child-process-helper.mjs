/** Child processes of the tests, each a `mode` described at its code. Plain .mjs, which fork() loads as it is. */

import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, relative } from "node:path";

import { cloneTree, digestFile, FileHashCache, GitRepository, LockFile, threadPoolTrim, watch } from "fast-fs-hash";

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

/** Every descriptor the process may still hold, opened, but for `left`; past the limit an open fails (EMFILE). */
function takeDescriptors(left = 0) {
  const fds = [];
  try {
    for (;;) {
      fds.push(openSync("/dev/null", "r"));
    }
  } catch {
    fds.splice(0, left).forEach((fd) => closeSync(fd));
    return { count: fds.length, release: () => fds.forEach((fd) => closeSync(fd)) };
  }
}

// Writes args.calls, each a list of blobs, into the repository at args.root once stdin ends, so that two begin at once.
if (args.mode === "write-same-objects") {
  const repository = new GitRepository({ root: args.root });
  repository.infoSync();
  process.stdout.write("ready");
  readFileSync(0);
  for (const bodies of args.calls) {
    repository.writeObjectsSync(
      bodies.map((body) => ({ type: "blob", data: Buffer.from(body) })),
      { fresh: args.fresh },
    );
  }
}

// Writes packs of new objects into the repository at args.root until killed, or its parent is gone.
if (args.mode === "write-objects") {
  const repository = new GitRepository({ root: args.root });
  const parent = process.ppid;
  for (let call = 0; process.ppid === parent; ++call) {
    repository.writeObjectsSync(
      [0, 1, 2, 3].map((i) => ({ type: "blob", data: Buffer.alloc(4 << 20, `${call} ${i} `) })),
      { fresh: true },
    );
  }
}

// Opens a cache (its lock taken) and sends { acquired, disposed }; on "release" closes it and sends { released: true }.
// With no message it hangs until killed or its parent is gone, the OS releasing the lock.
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

// Waits for the lock `key` of the file `path`, sending { pid } as the wait begins and { state } at its end; then the
// event loop decides whether this process ends, the lock still held.
if (args.mode === "lock-file") {
  process.channel.unref();
  const onWait = (pid) => process.send({ pid });
  const { path, key, maxHeldMs, tellWaits } = args;
  const lock = await new LockFile(path, { tellWaits }).lock(key, { onWait, maxHeldMs });
  process.send({ state: lock.state });
}

// Holds the lock `key` and sends the pid of a child that lives as long as the pipe its maker gave us as descriptor 4.
if (args.mode === "lock-file-parent") {
  const childProcess = await import("node:child_process");
  const lock = new LockFile(args.path).tryLock(args.key);
  const started = childProcess.spawn("cat", { stdio: [4, "ignore", "ignore"] });
  if (lock.state === "held") {
    process.send(started.pid);
  }
}

// Takes one lock over and over (none unless `locked`), its pid in dir/marks while it holds it: takes, holder, the
// holder's turn, takes in which another wrote there too. A holder found there is one line of dir/takeovers.
if (args.mode === "lock-file-hammer") {
  const { readSync } = await import("node:fs");
  const locks = new LockFile(args.path);
  const file = openSync(`${args.dir}/marks`, "r+");
  const takeovers = openSync(`${args.dir}/takeovers`, "a");
  const marks = new Float64Array(4);
  const read = () => readSync(file, marks, 0, 32, 0);
  const write = () => writeSync(file, marks, 0, 32, 0);
  for (;;) {
    const lock = args.locked ? await locks.lock("hammer") : undefined;
    read();
    if (marks[1] !== 0) {
      writeSync(takeovers, `${marks[1]}\n`);
    }
    const turn = marks[0];
    marks[1] = process.pid;
    marks[2] = turn;
    write();
    if (Math.random() < 0.2) {
      await new Promise((resolve) => setImmediate(resolve)); // killed or met here too
    }
    read();
    if (marks[1] !== process.pid || marks[2] !== turn) {
      marks[3]++;
    }
    marks[0]++;
    marks[1] = 0;
    write();
    lock?.release();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Starts a watcher and reports ready, then lets the event loop decide: whether this process exits on its own is the
// assertion, seen only in a process the test runner does not hold open.
if (args.mode === "watch-ref") {
  const w = watch({ paths: args.dir, backend: args.backend, ref: args.ref, onChange: () => {} });
  if (args.unrefAfterStart) {
    w.unref();
  }
  process.send({ ready: true });
  process.channel.unref(); // the IPC channel would otherwise hold us open and mask the watcher's ref state
}

// An unref'd watcher whose only pending work is a flush(): the barrier alone must keep us alive.
if (args.mode === "watch-flush") {
  const events = [];
  const w = watch({
    paths: args.dir,
    backend: args.backend,
    debounceMs: 60_000,
    maxDebounceMs: 60_000,
    onChange: (b) => events.push(...b.events.map((e) => e.path)),
  });
  await w.flush(); // the baseline taken, while the IPC channel still holds the process
  process.channel.unref();
  writeFileSync(join(args.dir, "a.txt"), "1");
  void w.flush().then(() => process.send({ events }, () => w.close()));
}

// Starts a watcher, flushes once, prints the error codes it reported as JSON and exits.
if (args.mode === "watch-error-codes") {
  const codes = [];
  const w = watch({ paths: args.paths ?? args.dir, backend: args.backend, onError: (e) => codes.push(e.code) });
  await w.flush();
  void w.close();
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

// Watcher A closed, then B started on the same files in the same turn, the loop held while B's walk opens them
// (A's handles cannot finish closing meanwhile); prints B's { backend, codes } as JSON.
if (args.mode === "watch-close-then-start") {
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
  writeSync(1, `${JSON.stringify({ backend, codes })}\n`);
}

// Prints isIgnored of each name against the working directory.
if (args.mode === "ignored-here") {
  console.log(JSON.stringify(new GitRepository({ root: args.dir }).isIgnoredSync(args.names)));
}

// Calls on a GitRepository of `dir` in turn, each `[method, ...args]`, or `["append", file, text]` to append to a file
// between them; prints their answers as JSON, a Buffer as its latin1 text.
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

// Prints as JSON what repositories on args.dir tell with no descriptor left, then with them back: four that keep what
// they read, asked before for all, for the place alone or for nothing; then ones that check, HEAD moved since.
if (args.mode === "no-descriptor") {
  const names = (list) => list?.toString().split("\0").slice(0, -1) ?? null;
  const asks = [
    (repository) => repository.isIgnoredSync([`${args.dir}/a/b/f`])[0],
    (repository) => repository.isIgnoredSync([`${args.dir}/a/`])[0],
    (repository) => repository.isIgnoredSync([`${args.dir}/plain/f`])[0],
    (repository) => repository.isIgnoredSync([`${args.dir}/linked/f`])[0],
    (repository) => repository.configSync()?.find(([key]) => key === "core.bare")?.[1] ?? null,
    (repository) => repository.configSync({ local: true })?.find(([key]) => key === "core.bare")?.[1] ?? null,
    (repository) => repository.infoSync()?.top ?? null,
    (repository) => repository.statusSync([`${args.dir}/changed`]).find((status) => status !== "unknown") ?? null,
    (repository) => repository.attributeSync([`${args.dir}/same`], "mark")[0],
    (repository) => repository.blobIdsSync([`${args.dir}/same`])[0],
    (repository) => names(repository.trackedSync()),
    (repository) => names(repository.untrackedSync()),
    (repository) => names(repository.changesSync()),
    (repository) => names(repository.searchSync("needle")),
    (repository) => repository.refsSync(["main"])?.[0]?.name ?? null,
    (repository) => repository.refListSync()?.map((ref) => ref.name) ?? null,
    (repository) => repository.worktreesSync()?.length ?? null,
    (repository) => repository.resolveSync(["HEAD:same"])?.[0] ?? null,
    (repository) => repository.readSync(["HEAD:same"])?.[0]?.data.toString() ?? null,
    (repository) => names(repository.treeSync("HEAD"))?.length ?? null,
    (repository) => repository.logSync()?.length ?? null,
  ];
  const env = process.env;
  // Another HOME is another state; without GIT_CONFIG_NOSYSTEM git's program is read for where its system files are
  const placed = { ...env, HOME: `${args.dir}/none`, GIT_CONFIG_NOSYSTEM: undefined };
  const repositories = [
    { revalidate: false },
    { revalidate: false, env: placed },
    { revalidate: false, env: { ...env, HOME: `${args.dir}/gone` } },
    { revalidate: false, env: { ...env, HOME: `${args.dir}/nowhere` } },
    {},
    { env: placed },
    { env: { ...env, GIT_CONFIG: ".git/config" } },
  ].map((options) => new GitRepository({ root: args.dir, ...options }));
  const answers = () => repositories.map((repository) => asks.map((ask) => ask(repository)));
  repositories[0].isIgnoredSync([`${args.dir}/top`]); // the place, the config and the top's rules
  repositories[1].infoSync();
  repositories[2].infoSync();
  utimesSync(`${args.dir}/.git/HEAD`, 1e9, 1e9);
  const taken = takeDescriptors();
  const none = answers();
  taken.release();
  console.log(JSON.stringify([none, answers()]));
}

// The value of args.key in the config of args.dir with args.left descriptors left, once they are back, and as another
// repository tells it, each `revalidate: false`; prints them as JSON.
if (args.mode === "few-descriptors") {
  const asking = () => new GitRepository({ root: args.dir, revalidate: false });
  const value = (repository) => repository.configSync()?.find(([key]) => key === args.key)?.[1] ?? null;
  const repository = asking();
  const taken = takeDescriptors(args.left);
  const few = [value(repository), repository.configSync() === null];
  taken.release();
  console.log(JSON.stringify([...few, value(repository), value(asking())]));
}

// A watcher of each of args.trees: no descriptor left, each of `touches` gets an old mtime and of `renames` is made;
// once they are back come `writes` ([path, text] each). Prints each one's events past the shortage and past the writes.
if (args.mode === "watch-shortage") {
  const watched = args.trees.map(({ dir, options }) => {
    const events = [];
    const onChange = (b) => void events.push(...b.events.map((e) => `${e.type} ${relative(dir, e.path) || "."}`));
    const w = watch({ paths: dir, gitState: true, debounceMs: 10_000, maxDebounceMs: 10_000, ...options, onChange });
    return { w, events };
  });
  const told = async () => {
    await Promise.all(watched.map((one) => one.w.flush()));
    return watched.map((one) => one.events.splice(0).sort());
  };
  await told();
  const taken = takeDescriptors();
  for (const { touches, renames } of args.trees) {
    touches?.forEach((path) => utimesSync(path, 1e9, 1e9));
    renames?.forEach(([from, to]) => renameSync(from, to));
  }
  // real wait: two root checks, which no state shows; a flush() on FSEvents would walk, finding no folder open
  await new Promise((resolve) => setTimeout(resolve, 1200));
  taken.release();
  const past = await told();
  for (const [path, text] of args.trees.flatMap((tree) => tree.writes ?? [])) {
    writeFileSync(path, text);
  }
  console.log(JSON.stringify([past, await told()]));
  await Promise.all(watched.map((one) => one.w.close()));
}

// A watcher past its OS limit: files written at once, another after a flush(); prints what each brought, as JSON (its
// free descriptors with `countFds`); with `small`, a second watcher on it too.
if (args.mode === "watch-limit") {
  const freeFds = () => {
    if (!args.countFds) {
      return -1; // opening every descriptor the process may hold takes seconds at a high limit
    }
    const taken = takeDescriptors();
    taken.release();
    return taken.count;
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
  const rules = () => writeFileSync(join(args.dir, ".gitignore"), "x.txt\ny.txt\n");
  if (args.rulesRead) {
    rules(); // read with what meets the limit: the rules move, their folder cannot be walked
  }
  const flushed = w.flush(); // its read of the events meets the limit
  if (!args.rulesRead) {
    rules(); // queued, unread at the swap
  }
  await flushed;
  await w.flush();
  writeFileSync(join(args.dir, "x.txt"), "22");
  writeFileSync(join(args.dir, "y.txt"), "1"); // untracked, ignored by the new rules
  await w.flush();
  await w.close();
  console.log(JSON.stringify({ codes, backend: w.backend, xy: events.filter((e) => / [xy]\.txt$/.test(e)) }));
}

// Reports ready; on "flush" awaits flush() and replies with the distinct paths delivered and any overflow.
if (args.mode === "watch-drop") {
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

// Polling watchers closed at once or within 3 ms of their start, their walk under way.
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

// A polling watcher's pool threads after a tick and after a flush(); prints { tick, flush } as JSON.
if (args.mode === "poll-threads") {
  const childProcess = await import("node:child_process");
  const { promises, readdirSync } = await import("node:fs");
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

// Prints twice the status of the file `name`, under a filter, with no handler of SIGPIPE.
if (args.mode === "git-filter-pipe") {
  // Node ignores the signal, until a listener is taken off: then it ends the process
  const ignore = () => {};
  process.on("SIGPIPE", ignore);
  process.off("SIGPIPE", ignore);
  const repository = new GitRepository({ root: args.dir, filters: true });
  const file = [`${args.dir}/${args.name}`];
  console.log(JSON.stringify([repository.statusSync(file), await repository.status(file)]));
}

// Clones `from` to each of `to`, `rounds` times over, all at once; prints how each call ended as JSON.
if (args.mode === "clone-trees") {
  const ends = [];
  for (let round = 0; round < args.rounds; ++round) {
    const calls = args.to.map((to) => cloneTree(args.from, to, args.options));
    ends.push(...(await Promise.allSettled(calls)).map((call) => call.reason?.code ?? "copied"));
  }
  console.log(JSON.stringify(ends));
}

// Trims idle pool threads, waits for their end, then submits fresh work, over and over: new work must not be stranded
// while the last idle thread detaches.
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
