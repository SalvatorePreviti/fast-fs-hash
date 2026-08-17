/**
 * Fire-and-forget housekeeping still in flight: cache sweeps and proxy pruning, which nothing waits on
 * during a build and which must never break one.
 *
 * Registered rather than truly forgotten so `await using` can mean what it says — a handle's async
 * dispose drains this, and only then is the process free of writes into its cache dir. Without it, a
 * caller that deletes the directory it just used races an unlink still walking it.
 */
const background = new Set<Promise<unknown>>();

/** Run `task` in the background, keeping it awaitable. Failures are the task's own to handle. */
export function trackBackground(task: Promise<unknown>): void {
  background.add(task);
  const drop = (): void => {
    background.delete(task);
  };
  task.then(drop, drop);
}

/** Settle everything {@link trackBackground} is holding, including work those tasks start in turn. */
export async function drainBackground(): Promise<void> {
  while (background.size > 0) {
    await Promise.allSettled([...background]);
  }
}

/**
 * Memoize a single async factory. Concurrent callers share the in-flight
 * Promise. On rejection the slot is cleared so the next caller retries.
 */
export function memoizePromise<T>(factory: () => Promise<T>): () => Promise<T> {
  let slot: Promise<T> | undefined;
  return () => {
    if (!slot) {
      const p = factory();
      p.catch(() => {
        if (slot === p) {
          slot = undefined;
        }
      });
      slot = p;
    }
    return slot;
  };
}

/**
 * Breadth-first walk of a queue that grows as it is walked, with up to `limit` loads in flight.
 *
 * Loads run continuously — a worker starts the next id the moment its own settles — but `commit`
 * is called in **queue order**, never in completion order, and it is `commit` that appends to
 * `queue`. So however the loads interleave, the traversal is byte-for-byte the one a serial
 * `for (head = 0; head < queue.length; ++head) await load(queue[head])` would have produced.
 * That matters wherever the visit order is observable in the output.
 *
 * Rejects with the first load failure; nothing is committed after it.
 */
export async function orderedWalk<T>(
  queue: string[],
  limit: number,
  load: (id: string) => Promise<T>,
  commit: (id: string, value: T) => void
): Promise<void> {
  const results = new Map<number, T>();
  let started = 0;
  let committed = 0;
  let inFlight = 0;
  let failed = false;
  await new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      while (!failed && inFlight < limit && started < queue.length) {
        const i = started++;
        ++inFlight;
        load(queue[i] as string).then(
          (value) => {
            results.set(i, value);
            --inFlight;
            drain();
          },
          (err) => {
            failed = true;
            reject(err);
          }
        );
      }
    };
    const drain = (): void => {
      if (failed) {
        return;
      }
      while (committed < started && results.has(committed)) {
        const i = committed++;
        const value = results.get(i) as T;
        results.delete(i);
        commit(queue[i] as string, value); // May append to `queue`.
      }
      pump();
      if (committed === queue.length && inFlight === 0) {
        resolve();
      }
    };
    drain();
  });
}

/**
 * Like {@link memoizePromise}, but each distinct key gets its own slot
 * sharing one Map. Rejection clears only that key's slot.
 */
export function memoizePromiseByKey<T>(factory: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const slots = new Map<string, Promise<T>>();
  return (key) => {
    const existing = slots.get(key);
    if (existing) {
      return existing;
    }
    const p = factory(key);
    p.catch(() => {
      if (slots.get(key) === p) {
        slots.delete(key);
      }
    });
    slots.set(key, p);
    return p;
  };
}
