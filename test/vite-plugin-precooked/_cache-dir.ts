import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Every file under a cache dir, as `/`-joined relative paths — `<id>/<bundle>/<target>/bundle.fsh`
 * from the root, or `bundle.fsh` if you pass the bundle's own directory.
 *
 * Recursive because the depth is not the test's business: what a test asserts is that a file with a
 * given name exists somewhere below, and the layout above it is free to change.
 */
export function cacheFiles(cacheDir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...cacheFiles(join(cacheDir, entry.name), `${prefix}${entry.name}/`));
    } else {
      out.push(prefix + entry.name);
    }
  }
  return out;
}

/** Direct subdirectories — the bundles inside an `<id>` folder, or the ids inside a cache root. */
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
