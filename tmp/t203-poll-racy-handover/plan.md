# fh:T203: a same-size racy write lost at a fallback to poll

Ticket: [fh:T203](http://127.0.0.1:47801/open/fh:T203). Clone 3, branch t203-poll-racy-handover (from live/main 5399b13c).
Expected size: ~120 lines (native ~70, tests ~40, docs ~10).

## Facts (probes: scratchpad t203/probe.mjs, probe2.mjs, base = live dist)

- kqueue keeps reading its fd until swapToPoll_ (the loop turn after requestFallback): a write before the swap is
  delivered (probe: 'after' order, 8/8 reported).
- The loss is a write landing after beginStop and before poll's first scan reads the file: the handed-over racy record
  has no hash, so the equal stat compares nothing (probe2: 20 racy files rewritten in onError(ELIMIT): 18-19 of 20
  reported, 9/10 runs lose one or more).
- A record no event reaches (kqueue: no vnode past the limit; inotify: folder unwatched past ENOSPC; FSEvents and
  Win32 at their fallbacks: nothing or a root unwatched) loses a racy write at any time after its read.
- watch_racy rejects an mtime past now + tick: a test's mtime must be within the tick (a whole second: 3 s).

## Shapes considered

- A (chosen): at the handover the old backend names its "unsure" racy file records in WatchBaseline::unsure: those no
  event reaches (hearsWrites_), and those whose tick is open past heardTo, the last read of its events. LoopFd notes
  uv_now (the loop's cached time: no syscall) at each read; queued events are dropped (fix check 1: no core call in a
  handover). Poll keeps a zero hash for each (content unknown): its first equal-stat compare reports an update.
  Cost: nothing on any event path; one pass over known_ at a swap.
- B (ticket's): a cutoff clock taken at each drain, carried in the baseline: a clock syscall per drain, and alone
  wrong for records no event reaches (kqueue at the limit, the main fallback cause). Its clock is now A's, as uv_now.
- C: every racy record unsure (T154's (a)): reports every file restated within a tick of its write (on Linux nearly
  every file written in the session) at an ENOSPC fallback. Rejected (T154 fix checks).
- D: records within the tick at the swap only (T154's (b)): loses the records no event reaches, and a write in the
  stall between the last drain and the swap (the final drain closes that). Rejected.

## Decisions (behaviour)

1. Racy watched file rewritten (same size, same mtime) after the swap, before poll reads it: update (base: lost).
2. Racy file whose tick is still open at the swap, not written: update (the accepted over-report: content unknown).
3. Racy file whose tick closed before the swap, not written: nothing (C would report it).
4. Win32 names every racy record unsure (no per-root hearsWrites_ yet): over-report at a Win32 fallback, safe side;
   idea filed for per-handle precision.

## Hazards

- Values: heardTo 0 (no fd, or the base handOver) marks every racy record; a future mtime within the tick is racy.
- Which object: known_ read before beginStop (kqueue's beginStop drops every node, so hearsWrites_ must run first:
  the first spike read it after and named every record unsure).
- Time: handOver runs on the loop thread before beginStop and calls nothing in the core (backend_ is null then);
  FSEvents and Win32 stop first (their threads write known_), heardTo 0.
- State: unsure travels in WatchBaseline only at a swap (handOver); retarget_'s takeBaseline unchanged.
- Effects: none on the core at the swap; the events left queued close with the fd.
- Prose: README watcher racy paragraph; startFrom, RacyContent, handOver docs.
- Checks: row red on base, mutants of the cutoff and of unknown() killed.

## Contract set

- IWatchBackend::handOver: callers swapToPoll_ only (PollBackend.h). Overrides: SnapshotBackendBase (FSEvents, Win32,
  base), LoopFdBackend (kqueue, inotify). Poll never hands over.
- hearsWrites_: SnapshotBackendBase default false; kqueue byPath_; inotify dirToWd_ of the folder.
- RacyContent::unknown: startFrom only.

## Done

- Spike green: row 8/8, FIX on base; mutants: cutoff → true killed (closed.txt), unknown() → no-op killed.
- Settled unreachable (superseded below: the final drain went): hearsWrites_ (an unwatched racy record whose tick closes before the swap needs a rescan longer than a
  tick); Win32/FSEvents handOver (not reachable on this machine).

## Fix check 113853 (P0)

- The final drain at handOver fed ingestSoon_ → takeBatch_ → setTargets_ → retargetBackend_ on a null backend_
  (swapToPoll_ moves it out first): a gitTracked watcher whose unread .gitignore change moved the tracked set crashed.
- Redesign (cause: a core call during the handover): no final drain. LoopFd notes uv_now at every read of fd_ (read_,
  one helper for poll_cb_, requestBarrier, drainForTargetChange) and at start(); heardTo_ turns it into wall time
  (loop time at or before the read: conservative). Queued events are dropped as before; a write since the last read
  shows in its stat, or its racy record's tick is open past heardTo (unsure). No hot-path cost (a field read).
- Rows: "swaps to polling with a rule change of a gitTracked watcher unread..." (child watch-limit-tracked) kills the
  drain shape; read_'s stamp and heardTo_ → 0 killed by the racy row.

<!-- devkit plan items: generated, change them through `devkit plan` -->

## Items: pending, in order

1. #1 Fix check 2 (20261213-121056) over the P0 redesign

<!-- /devkit plan items -->

Design review: skipped, the P0 fix removes a call (the final drain) and adds one fact with one owner and one writer
(LoopFd's heardAtMs_, written at each read of fd_ on the loop thread): no second home, copy or bridge; its failing row
(the crash) and fix check 2 prove it.

## Fix check 121056 (P3 ×2, PT3)

- start() reads uv_hrtime (pool thread), the heardTo_ doc, and a y.txt cell pinning the rule applied after the swap
  (seen failing: create y.txt). Settled.
- Merged live/main (fh:T193 in): gates green; watch + git-status 1582 passed. Landed.
