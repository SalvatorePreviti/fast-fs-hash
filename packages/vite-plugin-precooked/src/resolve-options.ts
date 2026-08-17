/**
 * Turning the declarative options into the few values the build path reads. Pure functions of their
 * arguments, split out of `define-bundles.ts` so the handle there is the state machine and nothing
 * else: these settle once per handle and are never consulted again.
 */
import { resolve as resolvePath } from "node:path";
import type {
  PrecookedBundleConfig,
  PrecookedBundlesHandle,
  PrecookedTarget,
  ResolvedSourceMaps,
  SourceMapsOption,
} from "./define-bundles-types.ts";
import { isUnderNodeModules, safeRealpath } from "./path-utils.ts";

/** Extract just `mode` from a {@link SourceMapsOption}; `undefined` when the object form omits it. Allocation-free. */
function extractSourceMapsMode(opt: SourceMapsOption | undefined): ResolvedSourceMaps["mode"] | undefined {
  if (opt === undefined) {
    return undefined;
  }
  if (opt === false || opt === "none") {
    return "none";
  }
  if (opt === true || opt === "internal") {
    return "internal";
  }
  if (opt === "all-external") {
    return "all-external";
  }
  return opt.mode;
}

/** Escalation order, so a handle can report the strongest mode across its bundles. */
const SOURCE_MAP_MODE_RANK: Record<ResolvedSourceMaps["mode"], number> = { none: 0, internal: 1, "all-external": 2 };

const NO_SHARED_PATHS: readonly string[] = [];

/**
 * Normalize {@link DefinePrecookedBundlesOptions.shareSourceText}. Resolved and canonicalized here,
 * once per handle, because the worker matches them as plain string prefixes on a hook that runs for
 * every module it loads — and because the path it compares against is the one node resolved, which is
 * a realpath.
 */
export function resolveShareSourceText(
  option: boolean | readonly string[] | undefined,
  projectRoot: string
): PrecookedBundlesHandle["shareSourceText"] {
  if (option === false) {
    return { nodeModules: false, paths: NO_SHARED_PATHS };
  }
  if (option === undefined || option === true) {
    return { nodeModules: true, paths: NO_SHARED_PATHS };
  }
  const paths: string[] = [];
  for (let i = 0, len = option.length; i < len; ++i) {
    paths.push(safeRealpath(resolvePath(projectRoot, option[i] as string)));
  }
  return { nodeModules: true, paths };
}

/** Resolve just the mode. Allocation-free. */
function resolveSourceMapsMode(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined,
  vendor: boolean | undefined
): ResolvedSourceMaps["mode"] {
  return extractSourceMapsMode(perBundle) ?? extractSourceMapsMode(handleLevel) ?? (vendor ? "none" : "internal");
}

/**
 * The strongest mode any bundle asks for. The plugin installs its worker-side remap once per process,
 * so it needs one answer for the whole handle: under-reporting silently disables remapping for that
 * bundle, over-reporting costs a setup file that finds no map.
 */
export function handleSourceMapsMode(
  bundles: readonly PrecookedBundleConfig[],
  handleLevel: SourceMapsOption | undefined
): ResolvedSourceMaps["mode"] {
  let strongest: ResolvedSourceMaps["mode"] = "none";
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const bundle = bundles[i] as PrecookedBundleConfig;
    const mode = resolveSourceMapsMode(bundle.sourceMaps, handleLevel, bundle.vendor);
    if (SOURCE_MAP_MODE_RANK[mode] > SOURCE_MAP_MODE_RANK[strongest]) {
      strongest = mode;
    }
  }
  return strongest;
}

/**
 * Normalize {@link SourceMapsOption} into the three knobs the build path
 * consumes. Precedence: per-bundle > handle-level > default `"internal"`, then
 * the target's own policy — which wins outright, since it is a hard requirement
 * of the runtime rather than a preference.
 */
export function resolveSourceMaps(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined,
  target: PrecookedTarget,
  vendor?: boolean | undefined
): ResolvedSourceMaps {
  // `vendor` moves the starting point only, so an explicit setting at either scope still wins.
  const out: ResolvedSourceMaps = {
    mode: vendor ? "none" : "internal",
    includeSourceMappingURL: false,
    includeSourcesContent: false,
  };
  applySourceMaps(out, handleLevel);
  applySourceMaps(out, perBundle);
  // A browser can't read the sibling `.map` the way our Node worker setup does:
  // it needs the directive, and the embedded sources keep vite's dev server from
  // reading (and rejecting, with an "outside its package" warning) each original
  // off disk. Both are in the fingerprint, so the targets never share an artifact.
  if (target === "browser" && out.mode !== "none") {
    out.includeSourceMappingURL = true;
    out.includeSourcesContent = true;
  }
  return out;
}

function applySourceMaps(out: ResolvedSourceMaps, opt: SourceMapsOption | undefined): void {
  if (opt === undefined) {
    return;
  }
  if (typeof opt !== "object") {
    out.mode = extractSourceMapsMode(opt) ?? out.mode;
    return;
  }
  if (opt.mode !== undefined) {
    out.mode = opt.mode;
  }
  if (opt.includeSourceMappingURL !== undefined) {
    out.includeSourceMappingURL = opt.includeSourceMappingURL;
  }
  if (opt.includeSourcesContent !== undefined) {
    out.includeSourcesContent = opt.includeSourcesContent;
  }
}

/**
 * Default `watch` to true only if some entry lives outside `node_modules`
 * (vendor packages don't change mid-session).
 */
export function resolveWatchSetting(cfg: PrecookedBundleConfig): boolean {
  if (cfg.watch !== undefined) {
    return cfg.watch;
  }
  // `vendor` says so directly, which the entry paths cannot when the entry is a local file that only
  // re-exports the dependency — the shape every "bundle this package as one file" wrapper takes.
  if (cfg.vendor) {
    return false;
  }
  const entries = cfg.entries;
  const keys = Object.keys(entries);
  for (let i = 0, len = keys.length; i < len; ++i) {
    const raw = entries[keys[i] as string] as string;
    if (isUnderNodeModules(raw)) {
      continue;
    }
    if (!isUnderNodeModules(safeRealpath(raw))) {
      return true;
    }
  }
  return false;
}
