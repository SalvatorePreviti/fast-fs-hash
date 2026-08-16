import type * as RolldownExperimentalNs from "rolldown/experimental";
import type { ConditionsOption, PrecookedTarget, ResolvedConditions } from "./define-bundles-types.ts";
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
  return { names, firstPartyOnly: firstPartyOf(perBundle) ?? firstPartyOf(handleLevel) ?? true };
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

/** Keyed by the full condition list, so two bundles asking for the same thing share one factory. */
const resolvers = new Map<string, Promise<RolldownExperimentalNs.ResolverFactory>>();

function resolverFor(
  target: PrecookedTarget,
  names: readonly string[]
): Promise<RolldownExperimentalNs.ResolverFactory> {
  const key = target + "\0" + names.join("\0");
  let factory = resolvers.get(key);
  if (factory === undefined) {
    const browser = target === "browser";
    factory = loadResolverCtor().then(
      (Ctor) =>
        new Ctor({
          conditionNames: [...names],
          extensions: [...EXTENSIONS],
          mainFields: [...(browser ? BROWSER_MAIN_FIELDS : NODE_MAIN_FIELDS)],
          ...(browser ? { aliasFields: [[...BROWSER_ALIAS_FIELDS]] } : {}),
        })
    );
    resolvers.set(key, factory);
  }
  return factory;
}

async function resolveWith(
  baseDir: string,
  specifier: string,
  target: PrecookedTarget,
  names: readonly string[]
): Promise<string | undefined> {
  try {
    const result = await (await resolverFor(target, names)).async(baseDir, specifier);
    return result.error ? undefined : result.path;
  } catch {
    return undefined;
  }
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
  const path = await resolveWith(baseDir, specifier, target, [...cond.names, ...baseConditions(target, kind)]);
  if (path === undefined || !cond.firstPartyOnly || !isUnderNodeModules(path)) {
    return path;
  }
  const real = safeRealpath(path);
  return isUnderNodeModules(real) ? undefined : real;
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
    (await resolveWith(baseDir, specifier, target, baseConditions(target, kind)))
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
  const base = await resolveWith(baseDir, specifier, target, baseConditions(target, kind));
  return base === extra ? undefined : extra;
}
