/**
 * Process-global run-once-per-interval gate.
 *
 * Keys live in a registry inside the native addon, so every `worker_thread` in
 * the process shares one view — the point being that a global chore (pruning a
 * cache directory, refreshing an index) runs once, not once per isolate.
 *
 * Nothing is persisted: a new process starts with an empty registry.
 *
 * @module
 */

import { binding } from "./init-native";

const { throttleClaim, throttleRelease: nativeRelease, throttleSize, throttleClear } = binding;

/** NOT the gate — `throttleClaim` above is, and that one is process-global. This
 *  only lets same-isolate callers await an already-running job, which a promise
 *  cannot do across isolates. A loser in another thread skips instead. */
let _inFlight: Map<string, Promise<unknown>> | undefined;

/**
 * Claim `key` for the next `ttlMs`. Returns `true` exactly once per interval,
 * process-wide — the caller that gets it owns the work; everyone else must skip.
 *
 * The claim is taken *before* the work runs, so two concurrent callers can
 * never both win. Call {@link throttleRelease} if the work fails, otherwise the
 * key stays claimed for the full interval.
 *
 * A `ttlMs` of `0` or less always returns `true` and records nothing.
 *
 * @example
 * ```ts
 * if (throttle(`prune:${cacheDir}`, 60 * 60_000)) {
 *   await pruneFiles(cacheDir, { maxAgeMs: 7 * 24 * 60 * 60_000 });
 * }
 * ```
 */
export function throttle(key: string, ttlMs: number): boolean {
  return throttleClaim(key, ttlMs);
}

/** Drop a claim so the next caller retries instead of waiting out the interval. */
export function throttleRelease(key: string): void {
  nativeRelease(key);
  _inFlight?.delete(key);
}

/**
 * Run `fn` at most once per `ttlMs`, process-wide, and never concurrently
 * within this isolate.
 *
 * Resolves to `fn`'s value only for the caller that actually ran it; every other
 * caller gets `undefined`. A caller that loses to an in-flight run *in this
 * isolate* still waits for it to finish, so the work is done once the promise
 * settles — a loser in another worker returns immediately, since the claim
 * already guarantees someone is doing it.
 *
 * If `fn` throws, the claim is released so the work can be retried, and the
 * rejection propagates to every caller sharing that run.
 */
export function throttleAsync<T>(key: string, ttlMs: number, fn: () => T | Promise<T>): Promise<T | undefined> {
  if (!throttleClaim(key, ttlMs)) {
    // Lost the claim: share this isolate's run if it is still going, else skip.
    const pending = _inFlight?.get(key) as Promise<T> | undefined;
    return pending ? pending.then(() => undefined) : Promise.resolve(undefined);
  }

  let promise: Promise<T>;
  try {
    promise = Promise.resolve(fn());
  } catch (error) {
    nativeRelease(key); // threw synchronously — nothing was ever in flight
    return Promise.reject(error);
  }

  const map = (_inFlight ??= new Map());
  const tracked = promise.then(
    (value) => {
      map.delete(key);
      return value;
    },
    (error) => {
      map.delete(key);
      nativeRelease(key);
      throw error;
    }
  );
  map.set(key, tracked);
  return tracked;
}

/** Number of live claims. Diagnostics and tests. */
export function throttleCount(): number {
  return throttleSize();
}

/** Drop every claim, in every worker thread. Intended for tests — in a process
 *  that runs test files as threads, this reaches the other files too. */
export function throttleClearAll(): void {
  throttleClear();
  _inFlight = undefined;
}
