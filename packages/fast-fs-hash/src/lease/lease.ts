/**
 * Process-global leases: a keyed, time-bounded claim that exactly one caller holds.
 *
 * Not a rate limiter — nothing is queued or delayed. A lease is taken or it is
 * not, and the winner owns the work for the rest of the interval. Use it so a
 * global chore (pruning a cache directory, refreshing an index) runs once rather
 * than once per isolate: keys live in a registry inside the native addon, so
 * every `worker_thread` in the process shares one view.
 *
 * Nothing is persisted: a new process starts with an empty registry.
 *
 * @module
 */

import { binding } from "../core/init-native";

const { leaseClaim, leaseRelease: nativeRelease, leaseSize, leaseClear } = binding;

/**
 * Take the lease on `key` for the next `ttlMs`. Returns a nonzero token exactly once
 * per interval, process-wide — the caller that gets it owns the work; everyone else
 * gets `0` and must skip, not wait. The token is truthy, so `if (tryLease(...))`
 * reads as a yes/no.
 *
 * The lease is taken *before* the work runs, so two concurrent callers can
 * never both win. Call {@link releaseLease} with the token if the work fails,
 * otherwise the key stays held for the full interval.
 *
 * A `ttlMs` of `0` or less (or `NaN`) always returns a token and records nothing;
 * releasing that token does nothing.
 *
 * @example
 * ```ts
 * const lease = tryLease(`prune:${cacheDir}`, 60 * 60_000);
 * if (lease) {
 *   try {
 *     await pruneFiles(cacheDir, { maxAgeMs: 7 * 24 * 60 * 60_000 });
 *   } catch (error) {
 *     releaseLease(`prune:${cacheDir}`, lease);
 *     throw error;
 *   }
 * }
 * ```
 */
export function tryLease(key: string, ttlMs: number): number {
  return leaseClaim(key, ttlMs);
}

/**
 * Drop the lease `token` (from {@link tryLease}) holds on `key`, so the next caller
 * retries instead of waiting out the interval. Once that lease has expired and another
 * caller claimed `key`, this does nothing: work that outlived its interval never frees
 * the next holder's lease.
 */
export function releaseLease(key: string, token: number): void {
  nativeRelease(key, token);
}

/**
 * Run `fn` at most once per `ttlMs`, process-wide. Sugar over {@link tryLease}
 * that also releases the lease if `fn` fails.
 *
 * Resolves to `fn`'s value for the caller that ran it and `undefined` for every
 * other caller — who does **not** wait for the run, and does not see its
 * rejection. Losing means "someone else owns this", not "the work is now done":
 * a loser in another `worker_thread` could never have been told when the run
 * finished, so no caller is, and the contract is the same everywhere. If you
 * need the result, hold the value yourself and let losers read it.
 */
export async function withLease<T>(key: string, ttlMs: number, fn: () => T | Promise<T>): Promise<T | undefined> {
  const token = leaseClaim(key, ttlMs);
  if (token === 0) {
    return undefined;
  }
  try {
    return await fn();
  } catch (error) {
    nativeRelease(key, token); // failed — let it be retried rather than wait out the interval
    throw error;
  }
}

/**
 * Number of live leases. Deliberately **not** part of the package's public API: a
 * count is not actionable (keys can be neither enumerated nor targeted), and it is
 * shared across every worker thread — so asserting on it races anything else in the
 * process. Exists for the registry's own size-bound tests.
 *
 * @internal
 */
export function leaseCount(): number {
  return leaseSize();
}

/** Drop every lease, in every worker thread. Intended for tests — in a process
 *  that runs test files as threads, this reaches the other files too. */
export function clearLeases(): void {
  leaseClear();
}
