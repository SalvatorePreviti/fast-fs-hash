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
import { readFileSync, statSync } from "node:fs";
import module from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
 * Package roots a bundle claims, as `[directory URL, specifier]` — published by the plugin in
 * `PRECOOKED_PACKAGE_ROOTS`. URLs, so the check below is a plain prefix test on what node already
 * hands us. Via the environment rather than a generated module so it also reaches a worker that
 * imports this file directly, and is known before the first resolution rather than whenever the first
 * artifact happens to load.
 */
function readRoots() {
  try {
    const raw = process.env.PRECOOKED_PACKAGE_ROOTS;
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

/**
 * Specifier -> node-entry filename, from `PRECOOKED_REDIRECTS`. A file the plugin rewrites rather than
 * an environment variable: a worker's environment is a snapshot from spawn, so it could never learn
 * about a bundle built lazily, mid-run.
 *
 * Reloaded on a miss, gated on the manifest's mtime and on a set of specifiers already known absent —
 * so a specifier nothing precooks costs one `stat` per manifest version, not one per resolution.
 */
let _redirects;
let _redirectsMtime = -1;
const _absent = new Set();

function loadRedirects(manifest) {
  try {
    const mtime = statSync(manifest).mtimeMs;
    if (mtime === _redirectsMtime) {
      return false;
    }
    _redirectsMtime = mtime;
    const dir = dirname(manifest);
    _redirects = new Map(
      Object.entries(JSON.parse(readFileSync(manifest, "utf8"))).map(([k, v]) => [k, pathToFileURL(join(dir, v)).href])
    );
    _absent.clear();
    return true;
  } catch {
    // No manifest yet — nothing is precooked for this run, or the first build has not finished.
    _redirects ??= new Map();
    return false;
  }
}

/**
 * The artifact's node entry for `specifier`, so a `require` from a module vite externalised lands on
 * the very file vite serves the rest of the graph — one instance, guaranteed by node's own module
 * cache rather than by matching two resolvers against each other.
 */
function lookupRedirect(specifier) {
  const manifest = process.env.PRECOOKED_REDIRECTS;
  if (!manifest || _absent.has(specifier)) {
    return undefined;
  }
  if (_redirects === undefined) {
    loadRedirects(manifest);
  }
  let hit = _redirects.get(specifier);
  if (hit === undefined && loadRedirects(manifest)) {
    hit = _redirects.get(specifier);
  }
  if (hit === undefined) {
    _absent.add(specifier);
  }
  return hit;
}

/** Bare, so worth asking about: a builtin, a path or a URL is never a precooked specifier. */
function isBareSpecifier(s) {
  const c = s.charCodeAt(0);
  return c !== 46 /* . */ && c !== 47 /* / */ && c !== 35 /* # */ && !s.startsWith("node:") && !s.includes(":");
}

/**
 * Warn once per package when node resolves a module to a file *inside* a precooked package. That is a
 * second instance of it — the artifact is the first — and nothing else reports it: both copies work,
 * so only their module-level state diverges, silently and far from here.
 *
 * Only reached when a redirect was not available — {@link lookupRedirect} fixes the ones it can. The
 * residual case is a bundle whose first build has not finished when something outside vite's graph
 * requires it, since the manifest names an entry only once it exists.
 */
function checkSecondInstance(roots, url, parentURL) {
  for (let i = 0; i < roots.length; i++) {
    const [dir, specifier] = roots[i];
    if (!url.startsWith(dir)) {
      continue;
    }
    // Dropped, not just reported: one warning names the problem, and an emptied list costs nothing.
    roots.splice(i, 1);
    process.emitWarning(
      `node loaded ${url} directly, but ${specifier} is precooked — this graph has two instances of it,` +
        ` and any module-level state in it is now split.${parentURL ? `\n  Reached from: ${parentURL}` : ""}` +
        `\n  Fix it where the importer resolves: point it at an ESM build so vite owns it, or precook it too.`,
      "PrecookedTwoInstances"
    );
    return;
  }
}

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
  const roots = readRoots();
  if (roots.length === 0 && !process.env.PRECOOKED_REDIRECTS) {
    module.registerHooks({ load: _load });
    return;
  }
  // `resolve`, not `load`: it is the hook that can redirect at all, and the only one carrying the
  // importer — which is what makes the fall-through warning actionable.
  module.registerHooks({
    load: _load,
    resolve: (specifier, context, nextResolve) => {
      if (isBareSpecifier(specifier)) {
        const redirect = lookupRedirect(specifier);
        if (redirect !== undefined) {
          return { url: redirect, shortCircuit: true };
        }
      }
      const resolved = nextResolve(specifier, context);
      if (roots.length > 0) {
        checkSecondInstance(roots, resolved.url, context?.parentURL);
      }
      return resolved;
    },
  });
}

// On import, not from a call in the stub: vite's SSR transform hoists a stub's imports above its
// statements, so a call would run once the artifact had already been fetched.
installPrecookedSourceHook();
