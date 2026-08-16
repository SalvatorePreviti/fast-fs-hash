import type * as RolldownExperimentalNs from "rolldown/experimental";
import type { ConditionsOption, PrecookedTarget } from "./define-bundles-types.ts";
import { loadResolverCtor } from "./lazy-loaders.ts";
import { isUnderNodeModules, safeRealpath } from "./path-utils.ts";

/** Rolldown's import kinds, as narrow as this package needs: only `require-call` changes a decision. */
export type ImportKind = "require-call" | (string & {});

/** A linked package's own sources beat its published build; see {@link ConditionsOption}. */
const DEFAULT_NAMES: readonly string[] = ["source"];

// Rolldown's documented per-(platform, kind) defaults. Reproduced rather than deferred to, because
// this plugin also resolves outside rolldown's resolver: a declared subpath that disagrees with the
// build graph puts two copies of one module in the artifact, silently.
const NODE_IMPORT: readonly string[] = ["import", "node", "default"];
const NODE_REQUIRE: readonly string[] = ["require", "node", "default"];
const BROWSER_IMPORT: readonly string[] = ["import", "browser", "default"];
const BROWSER_REQUIRE: readonly string[] = ["require", "browser", "default"];

/** Rolldown's defaults again — its resolver, not oxc's, is the one we have to agree with. */
const EXTENSIONS: readonly string[] = [".tsx", ".ts", ".jsx", ".js", ".json"];
const NODE_MAIN_FIELDS: readonly string[] = ["main", "module"];
const BROWSER_MAIN_FIELDS: readonly string[] = ["browser", "module", "main"];
const BROWSER_ALIAS_FIELDS: readonly string[] = ["browser"];

/** The conditions rolldown itself would use for this call site. */
export function baseConditions(target: PrecookedTarget, kind: ImportKind | undefined): readonly string[] {
  if (target === "browser") {
    return kind === "require-call" ? BROWSER_REQUIRE : BROWSER_IMPORT;
  }
  return kind === "require-call" ? NODE_REQUIRE : NODE_IMPORT;
}

/**
 * Normalized {@link ConditionsOption}, and the resolvers these conditions have already built.
 *
 * A class rather than a plain object in a side WeakMap: the cache's lifetime is this object's
 * lifetime either way, so weakness bought nothing — only keeping an implementation field off a
 * published type, which `#resolvers` does for free, at a property read instead of a WeakMap lookup
 * on every resolve. Constructed by `resolveConditions` alone.
 */
export class ResolvedConditions {
  /** Conditions to prepend, highest priority first. Empty disables the feature. */
  public readonly names: readonly string[];
  /** Whether the conditions are restricted to packages outside `node_modules`. */
  public readonly firstPartyOnly: boolean;
  /** Indexed by {@link kindIndex}; built on first use. */
  readonly #resolvers: Array<ResolverEntry | undefined> = [undefined, undefined, undefined, undefined];
  /** {@link resolversGeneration} these slots were filled against. */
  #generation = resolversGeneration;

  public constructor(names: readonly string[], firstPartyOnly: boolean) {
    this.names = names;
    this.firstPartyOnly = firstPartyOnly;
  }

  /**
   * These conditions layered over the ones rolldown would have used here.
   * @internal
   */
  public resolver(target: PrecookedTarget, kind: ImportKind | undefined): ResolverEntry {
    if (this.#generation !== resolversGeneration) {
      this.#generation = resolversGeneration;
      this.#resolvers.fill(undefined); // The factories these pointed at were dropped.
    }
    const i = kindIndex(target, kind);
    let entry = this.#resolvers[i];
    if (entry === undefined) {
      entry = resolverEntry(target, [...this.names, ...baseConditions(target, kind)]);
      this.#resolvers[i] = entry;
    }
    return entry;
  }
}

/** Normalize {@link ConditionsOption}. Handle-level names come first; an explicit list at either scope replaces the default. */
export function resolveConditions(
  perBundle?: ConditionsOption | undefined,
  handleLevel?: ConditionsOption | undefined
): ResolvedConditions {
  const bundleNames = namesOf(perBundle);
  const handleNames = namesOf(handleLevel);
  const names =
    bundleNames === undefined && handleNames === undefined
      ? DEFAULT_NAMES
      : dedupe([...(handleNames ?? []), ...(bundleNames ?? [])]);
  return new ResolvedConditions(names, firstPartyOf(perBundle) ?? firstPartyOf(handleLevel) ?? true);
}

function namesOf(opt: ConditionsOption | undefined): readonly string[] | undefined {
  return opt === undefined ? undefined : Array.isArray(opt) ? opt : (opt as { names: readonly string[] }).names;
}

function firstPartyOf(opt: ConditionsOption | undefined): boolean | undefined {
  return opt === undefined || Array.isArray(opt) ? undefined : (opt as { firstPartyOnly?: boolean }).firstPartyOnly;
}

function dedupe(names: readonly string[]): readonly string[] {
  return names.length < 2 ? names : [...new Set(names)];
}

/**
 * One resolver plus the answers it has already given. Both outlive a build; {@link
 * clearResolutionMemos} drops the answers at every build start and the factory too when something
 * moved on disk, since oxc's own package.json cache lives inside it. Within a build the memo
 * plateaus, because a graph asks the same (dir, specifier) questions over and over.
 */
interface ResolverEntry {
  /** The settled instance once it exists, so the hot path skips awaiting a resolved promise. */
  factory: RolldownExperimentalNs.ResolverFactory | undefined;
  pending: Promise<RolldownExperimentalNs.ResolverFactory>;
  /** `baseDir\0specifier` -> resolution. */
  memo: Map<string, Promise<string | undefined>>;
}

/** Keyed by the full condition list, so two bundles asking for the same thing share one entry. */
const resolvers = new Map<string, ResolverEntry>();

/** Bumped whenever the factories are dropped, so cached per-conditions slots know to refill. */
let resolversGeneration = 0;

function resolverEntry(target: PrecookedTarget, names: readonly string[]): ResolverEntry {
  const key = target + "\0" + names.join("\0");
  const existing = resolvers.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const browser = target === "browser";
  const entry: ResolverEntry = {
    factory: undefined,
    memo: new Map(),
    pending: loadResolverCtor().then((Ctor) => {
      const factory = new Ctor({
        conditionNames: [...names],
        extensions: [...EXTENSIONS],
        mainFields: [...(browser ? BROWSER_MAIN_FIELDS : NODE_MAIN_FIELDS)],
        ...(browser ? { aliasFields: [[...BROWSER_ALIAS_FIELDS]] } : {}),
      });
      entry.factory = factory;
      return factory;
    }),
  };
  resolvers.set(key, entry);
  return entry;
}

/** The four (target, kind) base entries, indexed by {@link kindIndex}. */
const baseEntries: Array<ResolverEntry | undefined> = [undefined, undefined, undefined, undefined];

function baseEntry(target: PrecookedTarget, kind: ImportKind | undefined): ResolverEntry {
  const i = kindIndex(target, kind);
  let entry = baseEntries[i];
  if (entry === undefined) {
    entry = resolverEntry(target, baseConditions(target, kind));
    baseEntries[i] = entry;
  }
  return entry;
}

/** Slot 0..3. Only `require-call` changes a decision, so every other kind shares a slot — and an
 *  index rather than a string key keeps the per-resolve lookup off the allocator. */
function kindIndex(target: PrecookedTarget, kind: ImportKind | undefined): number {
  return (target === "browser" ? 2 : 0) | (kind === "require-call" ? 1 : 0);
}

function resolveIn(entry: ResolverEntry, baseDir: string, specifier: string): Promise<string | undefined> {
  const key = baseDir + "\0" + specifier;
  let hit = entry.memo.get(key);
  if (hit === undefined) {
    hit = runResolve(entry, baseDir, specifier);
    entry.memo.set(key, hit);
  }
  return hit;
}

async function runResolve(entry: ResolverEntry, baseDir: string, specifier: string): Promise<string | undefined> {
  try {
    const result = await (entry.factory ?? (await entry.pending)).async(baseDir, specifier);
    return result.error ? undefined : result.path;
  } catch {
    return undefined;
  }
}

/**
 * The realpath of a `node_modules` path when that realpath is first-party, else `null`. Memoized
 * because it is a syscall and one linked file is reached by many importers.
 */
const firstPartyReal = new Map<string, string | null>();

/**
 * Forget every resolution. Called when a build starts: a dev server lives across `npm install`s and
 * file creations, and a cached "does not resolve" would outlive the thing that made it true.
 *
 * `dropResolvers` additionally throws the resolver instances away, for when something on disk
 * actually moved. oxc caches package.json reads INSIDE a factory, where our memo cannot reach, so a
 * manifest rewritten mid-session goes on resolving to its old target for that factory's whole life
 * (verified against oxc, not assumed). Dropped rather than `clearCache()`d: that mutates an instance
 * other bundles may be mid-resolve on, which oxc's own docs say returns wrong results — and bundles
 * do build concurrently here.
 */
export function clearResolutionMemos(dropResolvers: boolean): void {
  firstPartyReal.clear();
  if (dropResolvers) {
    resolvers.clear();
    baseEntries.fill(undefined);
    ++resolversGeneration;
    return;
  }
  for (const entry of resolvers.values()) {
    entry.memo.clear();
  }
}

function firstPartyRealpath(path: string): string | null {
  let real = firstPartyReal.get(path);
  if (real === undefined) {
    const resolved = safeRealpath(path);
    real = isUnderNodeModules(resolved) ? null : resolved;
    firstPartyReal.set(path, real);
  }
  return real;
}

/**
 * Resolve honouring the extra conditions, or `undefined` when they do not apply here. Under
 * `firstPartyOnly` an answer inside `node_modules` is refused: a published package's tarball is
 * already the artifact it means you to consume. A workspace package symlinked into `node_modules`
 * is first-party — its realpath says so, and that is the path returned.
 */
async function resolveExtra(
  baseDir: string,
  specifier: string,
  target: PrecookedTarget,
  kind: ImportKind | undefined,
  cond: ResolvedConditions
): Promise<string | undefined> {
  if (cond.names.length === 0) {
    return undefined;
  }
  const path = await resolveIn(cond.resolver(target, kind), baseDir, specifier);
  if (path === undefined || !cond.firstPartyOnly || !isUnderNodeModules(path)) {
    return path;
  }
  return firstPartyRealpath(path) ?? undefined;
}

/** Full resolution for callers with no bundler underneath them: extra conditions first, plain ones after. */
export async function resolveWithConditions(
  baseDir: string,
  specifier: string,
  target: PrecookedTarget,
  kind: ImportKind | undefined,
  cond: ResolvedConditions
): Promise<string | undefined> {
  return (
    (await resolveExtra(baseDir, specifier, target, kind, cond)) ??
    (await resolveIn(baseEntry(target, kind), baseDir, specifier))
  );
}

/**
 * The override for a `resolveId` hook: a path only when the extra conditions actually changed the
 * answer. Returning `undefined` for everything else leaves rolldown's own resolver in charge, so
 * this plugin cannot regress resolution it was never meant to have an opinion about.
 */
export async function resolveConditionOverride(
  baseDir: string,
  specifier: string,
  target: PrecookedTarget,
  kind: ImportKind | undefined,
  cond: ResolvedConditions
): Promise<string | undefined> {
  const extra = await resolveExtra(baseDir, specifier, target, kind, cond);
  if (extra === undefined) {
    return undefined;
  }
  const base = await resolveIn(baseEntry(target, kind), baseDir, specifier);
  return base === extra ? undefined : extra;
}
