/**
 * `orderedWalk` runs loads concurrently but must commit in queue order, because the cherry-pick
 * walk turns the commit order into entry indices, and those indices are baked into every slot name
 * on the merged surface. If completion order could leak into it, the same inputs would emit
 * different bytes run to run.
 */

import { expect, test } from "vite-plus/test";

import { orderedWalk } from "../../packages/vite-plugin-precooked/src/async-utils.ts";

/** Deterministic PRNG, so a failure reproduces. */
function rng(seed: number): () => number {
  return () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

/** A random graph of `n` nodes, each importing up to 5 others. */
function graph(n: number, seed: number): Map<string, string[]> {
  const next = rng(seed);
  const out = new Map<string, string[]>();
  for (let i = 0; i < n; ++i) {
    const deps: string[] = [];
    for (let k = Math.floor(next() * 6); k > 0; --k) {
      deps.push(`m${Math.floor(next() * n)}`);
    }
    out.set(`m${i}`, deps);
  }
  return out;
}

/** The serial walk `orderedWalk` has to be indistinguishable from. */
function serialOrder(g: Map<string, string[]>, roots: string[]): string[] {
  const visited = new Set(roots);
  const queue = [...roots];
  for (let head = 0; head < queue.length; ++head) {
    for (const dep of g.get(queue[head] as string) ?? []) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return queue;
}

async function concurrentOrder(g: Map<string, string[]>, roots: string[], jitter: () => number): Promise<string[]> {
  const visited = new Set(roots);
  const queue = [...roots];
  const committed: string[] = [];
  await orderedWalk<string[]>(
    queue,
    8,
    // Random latency, so completion order and queue order genuinely diverge.
    (id) => new Promise((resolve) => setTimeout(() => resolve(g.get(id) ?? []), Math.floor(jitter() * 4))),
    (id, deps) => {
      committed.push(id);
      for (const dep of deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    },
  );
  return committed;
}

test("commits in queue order however the loads interleave", async () => {
  const jitter = rng(99);
  for (let seed = 1; seed <= 20; ++seed) {
    const g = graph(40, seed);
    const roots = ["m0", "m1", "m2"];
    expect(await concurrentOrder(g, roots, jitter)).toEqual(serialOrder(g, roots));
  }
});

test("visits every reachable node exactly once, and nothing unreachable", async () => {
  const g = new Map([
    ["a", ["b", "c"]],
    ["b", ["d"]],
    ["c", ["d", "a"]], // cycle back to a root
    ["d", []],
    ["orphan", ["a"]],
  ]);
  expect(await concurrentOrder(g, ["a"], rng(7))).toEqual(["a", "b", "c", "d"]);
});

test("rejects with the first load failure", async () => {
  const boom = new Error("boom");
  const committed: string[] = [];
  await expect(
    orderedWalk(
      ["a", "b", "c"],
      2,
      (id) => (id === "b" ? Promise.reject(boom) : Promise.resolve(undefined)),
      (id) => {
        committed.push(id);
      },
    ),
  ).rejects.toBe(boom);
  expect(committed).not.toContain("c");
});

test("resolves immediately on an empty queue", async () => {
  await expect(
    orderedWalk(
      [],
      4,
      () => Promise.reject(new Error("must not load")),
      () => {
        throw new Error("must not commit");
      },
    ),
  ).resolves.toBeUndefined();
});
