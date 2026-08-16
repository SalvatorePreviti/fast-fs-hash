/**
 * Imported first by a setup stub — see `precookedSetup` and the `registerHooks` option. Also published
 * as `vite-plugin-precooked/source-hook`, for code that loads an artifact before setup files run: a
 * custom vitest environment builds its window before them, so a stub cannot get there first.
 *
 * Node reads an artifact's text per worker and V8 keeps it for as long as the module lives, so a 2.9 MB
 * `.precook.mjs` costs 5.76 MB of heap in every one of them. This serves that text from one
 * process-wide buffer instead, through a `module.registerHooks` load hook.
 *
 * A setup stub, not the artifact's own prologue like the stack remap: the prologue runs after node has
 * already read the artifact, so it could only ever help the *next* one.
 */
import module from "node:module";
import { fileURLToPath } from "node:url";

/**
 * Module-level, so it is per THREAD rather than per test file: vitest resets its module registry
 * between test files but node's is untouched, and this file is external to vite. Without that, a run
 * would chain one hook per test file and every module load would walk all of them.
 */
let _installed = false;

/** Lazy: a worker that loads no artifact must not pay for the addon. */
let _sharedSourceTextSync;

const _load = (url, context, nextLoad) => {
  // Vitest appends `?vitest=<timestamp>` to externalized URLs to bust node's ESM cache on reload, so
  // matching the raw URL would quietly never fire in the one environment this exists for.
  const q = url.indexOf("?");
  const file = q === -1 ? url : url.slice(0, q);
  if (!file.endsWith(".precook.mjs")) {
    return nextLoad(url, context);
  }
  let source;
  try {
    const shared = (_sharedSourceTextSync ??= module.createRequire(import.meta.url)(
      "fast-fs-hash/source-text"
    ).sharedSourceTextSync);
    source = shared(fileURLToPath(file));
  } catch {
    // Addon missing or unloadable — node reading the file itself is the whole fallback.
  }
  return source === undefined ? nextLoad(url, context) : { format: "module", source, shortCircuit: true };
};

/**
 * Install the shared-source loader for this thread. A no-op before node 22.15, which is where
 * `registerHooks` landed: the alternative is `--experimental-loader`, and a plugin has no business
 * forcing a flag onto its consumer's node.
 */
export function installPrecookedSourceHook() {
  if (_installed || typeof module.registerHooks !== "function") {
    return;
  }
  _installed = true;
  module.registerHooks({ load: _load });
}

// On import, not from a call in the stub: vite's SSR transform hoists a stub's imports above its
// statements, so a call would run once the artifact had already been fetched.
installPrecookedSourceHook();
