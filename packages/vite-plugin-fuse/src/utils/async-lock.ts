/**
 * Process-level async keyed lock for serialising concurrent async operations.
 *
 * Provides a simple in-process mutex keyed by string. Multiple callers
 * targeting the same key are chained sequentially via a promise chain so
 * they never execute concurrently. Different keys run independently.
 *
 * Used to serialise `viteBuild()` calls that write to the same output file
 * across concurrent ViteFuse instances in the same process. When caching
 * is enabled, it prevents duplicate builds; when `writeOutFiles` is
 * enabled, it prevents concurrent Rollup writes to the same `.mjs` file.
 *
 * @module
 */

const locks = new Map<string, Promise<void>>();

/**
 * Runs `fn` while holding an exclusive lock for `key`.
 *
 * Operations targeting the same key are chained sequentially via a promise
 * chain so concurrent async calls never race on the same resource.
 *
 * When a prior operation is in progress, the caller waits for it to complete,
 * then executes `fn`. `fn` should re-check whether work is still needed
 * (e.g. validate a cache) before starting expensive work.
 *
 * Errors in `fn` are propagated to the caller but do not break the chain —
 * subsequent callers will still run after the failed operation completes.
 *
 * @param key The lock key (typically a file path).
 * @param fn The async work to perform while holding the lock.
 */
export async function runWithLock(key: string, fn: () => Promise<void>): Promise<void> {
  const previous = locks.get(key);
  const work = previous ? previous.then(fn) : fn();
  const sentinel = work.catch(() => {});
  locks.set(key, sentinel);
  try {
    await work;
  } finally {
    if (locks.get(key) === sentinel) {
      locks.delete(key);
    }
  }
}
