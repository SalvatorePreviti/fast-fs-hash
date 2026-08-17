import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Every file a cache dir holds, as `/`-joined relative paths — `<bundle>.<fp>/bundle.precook.mjs`
 * alongside the root-level manifests and stubs. One level of nesting is all the layout has.
 */
export function cacheFiles(cacheDir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const inner of readdirSync(join(cacheDir, entry.name))) {
        out.push(`${entry.name}/${inner}`);
      }
    } else {
      out.push(entry.name);
    }
  }
  return out;
}

/** The generation directories — one per bundle configuration, each evicted whole. */
export function generationDirs(cacheDir: string): string[] {
  return readdirSync(cacheDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}

/** Gitignored scratch; one subdirectory per test file (or per child vitest run). */
export const CACHE_ROOT = join(import.meta.dirname, "tmp", "cache");

const claimed = new Set<string>();

/**
 * Cache dir private to `name` and this process.
 *
 * The default — `<repo>/node_modules/.precooked` — is one directory shared by
 * every test and every concurrent run: two files that build the same config land
 * on the same artifact and the same lock. Pid-scoped so concurrent runs stay
 * independent, and wiped on first claim so a recycled pid starts cold.
 */
export function cacheDirFor(name: string): string {
  const dir = join(CACHE_ROOT, `${name}-${process.pid}`);
  if (!claimed.has(dir)) {
    claimed.add(dir);
    rmSync(dir, { recursive: true, force: true });
  }
  return dir;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // alive, just not ours
  }
}

/**
 * Global setup: drop the cache dirs of runs that have exited. Keyed on pid
 * liveness rather than wiping the root, so a concurrently running suite — the
 * way a load-sensitive failure gets reproduced — keeps its own dirs.
 */
export default function reapStaleCacheDirs(): void {
  let entries: string[];
  try {
    entries = readdirSync(CACHE_ROOT);
  } catch {
    return; // nothing has run yet
  }
  for (const entry of entries) {
    const pid = Number(entry.slice(entry.lastIndexOf("-") + 1));
    if (!(pid > 0) || !isRunning(pid)) {
      rmSync(join(CACHE_ROOT, entry), { recursive: true, force: true });
    }
  }
}
