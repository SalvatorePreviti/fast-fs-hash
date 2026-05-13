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
