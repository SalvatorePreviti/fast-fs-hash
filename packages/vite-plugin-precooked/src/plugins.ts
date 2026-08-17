import { createRequire, isBuiltin } from "node:module";
import { basename as pathBasename, dirname as pathDirname, resolve as pathResolve } from "node:path";
import type { ImportKind } from "./conditions.ts";
import { resolveConditionOverride } from "./conditions.ts";
import type {
  CjsResolutionOption,
  CjsResolutionResolver,
  PrecookedAlias,
  PrecookedTarget,
  ResolvedConditions,
  TransitivePackagesDecision,
  TransitivePackagesOption,
  TransitivePackagesResolver,
} from "./define-bundles-types.ts";
import { buildIntrinsicsBanner, intrinsicsRuntime } from "./intrinsics.ts";
import {
  INTRINSICS_CODE_RE,
  INTRINSICS_FILE_RE,
  isAbsoluteId,
  isCjsSource,
  isNodeBuiltin,
  relativeUnder,
} from "./path-utils.ts";

/** Native rust MagicString ctor (`RolldownMagicString`), when available. */
type MagicStringCtor = new (source: string) => { prepend(content: string): unknown };

export function buildIntrinsicsPlugin(MagicString?: MagicStringCtor | undefined) {
  return {
    name: "vite-plugin-precooked:intrinsics",
    transform: {
      // Both filters run in rust pre-handler; `code` skips files with no intrinsic
      // tokens. Banner returns null for comment-only matches (the `!== null` guard).
      filter: { id: INTRINSICS_FILE_RE, code: INTRINSICS_CODE_RE },
      handler(code: string, id: string): { code: unknown; map?: null } | null {
        const banner = buildIntrinsicsBanner(code, id, isCjsSource(id, undefined));
        if (banner === null) {
          return null;
        }
        if (MagicString) {
          const ms = new MagicString(code);
          ms.prepend(banner);
          return { code: ms };
        }
        return { code: banner + code, map: null };
      },
    },
    intro: () => intrinsicsRuntime,
  };
}

/**
 * Native addons, always external — `transitivePackages` does not get a say, because there is no
 * bundling a binary. Rolldown otherwise reads the `.node` as text and fails with "stream did not
 * contain valid UTF-8", naming the addon rather than the package that asked to be bundled.
 *
 * Separate from {@link buildExternalsPlugin} for its filter: that one sees only bare specifiers, and
 * an addon is reached relatively (`require("../build/Release/x.node")`) from its package's loader.
 * Safe as an absolute external because a `.node` is only ever reachable by `require`, which loads a
 * binary by path — an ESM `import` of one would not resolve either way.
 */
export function buildNativeAddonPlugin(externalIds?: Set<string> | undefined) {
  return {
    name: "vite-plugin-precooked:native-addons",
    resolveId: {
      filter: { id: /\.node$/ },
      handler(this: ResolveIdCtx, source: string, importer: string | undefined, extra?: { kind?: ImportKind }) {
        return externalize(this, source, importer, externalIds, extra?.kind);
      },
    },
  };
}

/**
 * Virtual, and deliberately not ending in `.css`: rolldown rejects a `.css` id outright ("Bundling
 * CSS is no longer supported") before any `load` hook runs, whatever source that hook would return.
 */
const CSS_PREFIX = "\0precooked-css:";

/** Trails the path so the id does not *end* in `.css` either — that suffix is what rolldown checks. */
const CSS_SUFFIX = ":text";

/**
 * CSS handling. Rolldown has no CSS pipeline, so a `.css` import inside a bundle is a build error
 * unless something answers for it — see {@link PrecookedBundleConfig.css}.
 *
 * `"empty"` collapses every stylesheet to one module exporting `""`, which is what vite hands a
 * `css: false` test run: a package that reads its stylesheet as a string and injects it at runtime
 * then behaves identically bundled and unbundled.
 */
export function buildCssPlugin(mode: "empty" | "inline", readFile: (file: string) => Promise<string>) {
  return {
    name: "vite-plugin-precooked:css",
    resolveId: {
      filter: { id: /\.css$/ },
      handler(source: string, importer: string | undefined): string | null {
        // One id for every stylesheet under "empty", so 75 imports collapse to a single module.
        if (mode === "empty") {
          return CSS_PREFIX;
        }
        if (isAbsoluteId(source)) {
          return CSS_PREFIX + source + CSS_SUFFIX;
        }
        return importer === undefined ? null : CSS_PREFIX + pathResolve(pathDirname(importer), source) + CSS_SUFFIX;
      },
    },
    load: {
      filter: { id: /^\0precooked-css:/ },
      async handler(id: string): Promise<string> {
        const file = id.slice(CSS_PREFIX.length, -CSS_SUFFIX.length);
        return `export default ${file === "" ? '""' : JSON.stringify(await readFile(file))};`;
      },
    },
  };
}

/**
 * Aliases for RELATIVE and ABSOLUTE ids inside the bundle, with vite's matching rule. Bare specifiers
 * are aliased by the externals plugin instead, so that an aliased dependency can still be externalized.
 *
 * The result is handed back to the resolver rather than returned as final: a prefix alias yields a
 * path fragment that still needs extension and `exports` resolution.
 */
export function buildAliasPlugin(aliases: readonly PrecookedAlias[]) {
  return {
    name: "vite-plugin-precooked:alias",
    resolveId: {
      // The inverse of the externals plugin's exclusion, and the reason it is a rust filter rather than
      // a test in the handler: bare specifiers belong to that plugin, aliases and all — rewriting one to
      // a path here would stop it looking like a package, and it only considers bare ids, so an aliased
      // dependency could then only ever be inlined. Every one of them used to make the round trip into
      // JS to be told exactly that.
      filter: { id: /^[./\0]/ },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined) {
        for (let i = 0, len = aliases.length; i < len; ++i) {
          const { find, replacement } = aliases[i] as PrecookedAlias;
          const aliased = applyAlias(source, find, replacement);
          if (aliased !== undefined) {
            // `skipSelf` guards the loop: the replacement may still match this same alias.
            return (await this.resolve(aliased, importer, { skipSelf: true }))?.id ?? aliased;
          }
        }
        return null;
      },
    },
  };
}

/** vite/rollup alias semantics: exact or `find/` prefix for a string, test-and-replace for a RegExp. */
function applyAlias(source: string, find: string | RegExp, replacement: string): string | undefined {
  if (typeof find !== "string") {
    return find.test(source) ? source.replace(find, replacement) : undefined;
  }
  if (source === find) {
    return replacement;
  }
  return source.startsWith(find) && source.charCodeAt(find.length) === SLASH_CODE
    ? replacement + source.slice(find.length)
    : undefined;
}

const SLASH_CODE = 47;

/** First matching alias for a bare specifier, or `undefined` when none matches. */
function aliasedTarget(aliases: readonly PrecookedAlias[], source: string): string | undefined {
  for (let i = 0, len = aliases.length; i < len; ++i) {
    const { find, replacement } = aliases[i] as PrecookedAlias;
    const aliased = applyAlias(source, find, replacement);
    if (aliased !== undefined) {
      return aliased;
    }
  }
  return undefined;
}

/**
 * A `cjsResolution` option as one predicate, or `undefined` when it selects nothing — which is what
 * lets the caller skip installing the plugin at all.
 */
export function cjsResolutionPredicate(opt: CjsResolutionOption | undefined): CjsResolutionResolver | undefined {
  if (opt === undefined || opt === false) {
    return undefined;
  }
  if (opt === true) {
    return () => true;
  }
  if (typeof opt === "function") {
    return opt;
  }
  const set = opt instanceof Set ? opt : new Set(opt);
  // A package name covers its subpaths: `react-dom` and `react-dom/client` are one install, and naming
  // only the barrel would leave the deep import on the other half of a dual package.
  return (id: string) => set.has(packageNameOf(id)) || undefined;
}

/** The package a bare specifier belongs to: two segments when scoped, one otherwise. */
function packageNameOf(id: string): string {
  let i = id.indexOf("/");
  if (i !== -1 && id.charCodeAt(0) === 64 /* @ */) {
    i = id.indexOf("/", i + 1);
  }
  return i === -1 ? id : id.slice(0, i);
}

export interface BuildResolutionPluginOptions {
  target: PrecookedTarget;
  /** Extra export conditions — see {@link ConditionsOption}. Empty names skip that half. */
  conditions: ResolvedConditions;
  /** Forces `require` semantics, so the two options compose instead of one silently undoing the other. */
  cjsResolution: CjsResolutionResolver | undefined;
}

/**
 * Export conditions and `require` resolution — see {@link ConditionsOption} and
 * {@link PrecookedBundleConfig.cjsResolution}. Runs after the externals plugin, so it only picks the
 * *file* for something already destined to be bundled: an external is resolved with the conditions its
 * runtime will actually use, and `source` is a lie there.
 *
 * One plugin for two options because they share a filter and a question. Two meant two rust→JS round
 * trips for every bare specifier in the graph, and — since the conditions half needs the `require`
 * verdict to pick its kind — two calls to the user's own `cjsResolution` predicate per resolve.
 */
export function buildResolutionPlugin(opts: BuildResolutionPluginOptions) {
  const { target, conditions, cjsResolution } = opts;
  const hasConditions = conditions.names.length > 0;
  // One `require` per importer, not per resolve: every module in a package asks from the same path.
  const requires = new Map<string, ReturnType<typeof createRequire>>();
  return {
    name: "vite-plugin-precooked:resolution",
    resolveId: {
      // Same exclusion as the externals plugin: both halves only ever consult a package's
      // `exports`/`imports`, which relative and absolute ids never reach.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(
        source: string,
        importer: string | undefined,
        extra?: { kind?: ImportKind }
      ): Promise<string | null> {
        if (importer === undefined) {
          return null;
        }
        const asRequire = cjsResolution !== undefined && (await cjsResolution(source, importer)) === true;
        if (hasConditions) {
          const kind = asRequire ? "require-call" : extra?.kind;
          const hit = await resolveConditionOverride(pathDirname(importer), source, target, kind, conditions);
          if (hit !== undefined) {
            return hit;
          }
        }
        if (!asRequire) {
          return null;
        }
        try {
          let req = requires.get(importer);
          if (req === undefined) {
            req = createRequire(importer);
            requires.set(importer, req);
          }
          // Absolute only: `require.resolve` echoes the bare name for a builtin (`fs`, and `node:fs`
          // alike), which rolldown would then try to load as a file in the project root.
          const resolved = req.resolve(source);
          return isAbsoluteId(resolved) ? resolved : null;
        } catch {
          return null;
        }
      },
    },
  };
}

/** Static fallback when `transitivePackages` names no per-id rule. */
function staticTransitiveDecision(opt: TransitivePackagesOption | undefined): TransitivePackagesDecision {
  return opt === "bundle" ? "bundle" : "external";
}

/**
 * The per-id rule of a `transitivePackages` option, or `undefined` when it has none. A name list
 * becomes the callback it is shorthand for: listed ids bundle, the rest defer to the next level.
 */
function transitiveResolver(opt: TransitivePackagesOption | undefined): TransitivePackagesResolver | undefined {
  if (typeof opt === "function") {
    return opt;
  }
  if (opt === undefined || typeof opt === "string") {
    return undefined;
  }
  const set = opt instanceof Set ? opt : new Set(opt);
  return (id: string) => (set.has(id) ? "bundle" : undefined);
}

interface ResolveIdCtx {
  resolve(
    source: string,
    importer?: string,
    options?: { skipSelf?: boolean; kind?: ImportKind | undefined }
  ): Promise<{ id: string } | null>;
}

/**
 * What a bundle's `dependsOn` siblings expose, resolved for this build. A dependency's specifier
 * externalizes to a real proxy file re-exporting it from that sibling's artifact — the artifact itself
 * is not importable for a declared name, since a merged bundle keeps its entries in `__precooked_*`
 * slots.
 */
export interface DependencyExternals {
  /** Whether some dependency exposes `specifier`. */
  has(specifier: string): boolean;
  /**
   * Absolute path of the node-loadable proxy for `specifier`. Only valid where {@link has} is true.
   * Derived, not written here — the dependency's own resolve puts the file on disk, and the path
   * survives its every rebuild, so nothing baked into this artifact goes stale.
   */
  entry(specifier: string): string;
}

export interface BuildExternalsPluginOptions {
  /** This bundle's name. */
  name: string;
  /** Composed handle + bundle aliases. Applied to bare specifiers here, not in the alias plugin. */
  aliases: readonly PrecookedAlias[];
  /** Directory the artifact is written to — what a relative external is resolved against. */
  outDir: string;
  /** An external under this root is emitted relative to {@link outDir}; anything else stays absolute. */
  projectRoot: string;
  /**
   * Selects what counts as a built-in. Under `"node"` a bare `fs` is one; under `"browser"` it is the
   * npm shim a browser build is meant to bundle, so only the unambiguous `node:` prefix qualifies.
   */
  target: PrecookedTarget;
  /** Specifiers reachable through `dependsOn`. See {@link DependencyExternals}. */
  dependencies?: DependencyExternals | undefined;
  /**
   * Specifier -> owning bundle, for every specifier a sibling declares that this bundle neither
   * depends on nor declares itself. Importing one is an error rather than a silent fall-through to
   * node resolution, which lands on the package's real (usually unbuilt) `dist/` and yields a second
   * copy nothing reports.
   *
   * Declared `entries` keys only — a sibling's *expanded* subpaths would need that sibling built to
   * enumerate, which is exactly the ordering `dependsOn` exists to declare.
   */
  siblingSpecifiers?: ReadonlyMap<string, string> | undefined;
  /**
   * Resolves one of {@link siblingSpecifiers} to that bundle's proxy path, making the edge without
   * anyone declaring it. Absent leaves those specifiers to the rules below.
   */
  siblingEntry?: ((specifier: string, owner: string) => Promise<string>) | undefined;
  /**
   * Declared specifier -> entry file. A bare import of a declared specifier from *inside* the bundle
   * pins to the declared file, not to whatever node resolution picks: a package whose entry is its ESM
   * build otherwise gets a second, CJS copy of itself inlined alongside the first, silently.
   */
  entries: Readonly<Record<string, string>>;
  perBundle: TransitivePackagesOption | undefined;
  handleLevel: TransitivePackagesOption | undefined;
  /**
   * Populated with every id externalized during the build. The merge plugin's
   * single-pass graph walk consults it to skip externals — `this.load` on an
   * external id hangs, and externals resolve to absolute paths indistinguishable
   * from internal source files.
   */
  externalIds?: Set<string> | undefined;
}

/**
 * Externals plugin. Decision precedence (high → low):
 * 1. Internal: declared bundle entries.
 * 2. External: a `dependsOn` sibling's specifier, to that sibling's node entry.
 * 3. External: `node:*` built-ins. Above the next rule because a built-in is one instance the runtime
 *    hands out, so a sibling declaring one cannot produce the second copy rule 4 exists to catch.
 * 4. External: any other sibling's specifier, to that sibling's node entry — the same edge rule 2
 *    makes, without anyone having declared it. See {@link BuildExternalsPluginOptions.siblingEntry}.
 * 5. Per-bundle `transitivePackages` callback (if function).
 * 6. Handle-level `transitivePackages` callback (if function).
 * 7. Static fallback (per-bundle ?? handle-level ?? "external").
 *
 * `entries` — anyone's — outranks `transitivePackages`, which is why rules 2 and 4 sit above the
 * callbacks: a declared entry is not a transitive package, it is a stated override of what that
 * specifier means. A blanket `transitivePackages: "bundle"` is a policy for the packages nobody named,
 * and letting it answer for a named one is how a second copy gets inlined with nothing to report it.
 * To keep your own copy anyway, declare the specifier in this bundle's `entries` and rule 1 takes it.
 */
export function buildExternalsPlugin(opts: BuildExternalsPluginOptions) {
  const { perBundle, handleLevel, externalIds, dependencies, siblingSpecifiers, siblingEntry, aliases } = opts;
  const { outDir, projectRoot } = opts;
  /** One place for both cross-bundle rules, so the relative-id reasoning cannot drift between them. */
  const crossBundleExternal = (file: string): { id: string; external: true } => {
    // Relative, unlike every other external here: the proxy is a SIBLING of this artifact, so the two
    // always move together and an absolute path would be the one thing pinning an otherwise
    // self-contained bundle to the machine that built it.
    const id = "./" + pathBasename(file);
    externalIds?.add(id);
    externalIds?.add(file);
    return { id, external: true };
  };
  /**
   * Relative to the artifact, for the same reason {@link crossBundleExternal} is: an absolute path is
   * the one thing pinning an otherwise self-contained bundle to the machine that built it, and the
   * artifact name is already checkout-independent (the fingerprint relativizes its inputs) — so a
   * shared or restored cache would otherwise serve paths from someone else's disk.
   *
   * Only under `projectRoot`, where the distance from the cache dir is the same in every checkout.
   * Outside it — a linked package, another node_modules root — absolute is the only stable answer.
   * Rolldown resolves a relative external against the output chunk, not the importing module.
   */
  const portable = (id: string): string => {
    const rel = relativeUnder(projectRoot, outDir, id);
    if (rel === undefined) {
      return id;
    }
    externalIds?.add(rel);
    return rel;
  };
  // A Map, not the object: `entries` comes from user config, so a specifier named `toString` or
  // `constructor` would otherwise hit `Object.prototype` and be returned as a module id.
  const entries = new Map(Object.entries(opts.entries));
  const isBuiltinFor = opts.target === "node" ? isBuiltin : isNodeBuiltin;
  const callbacks = [transitiveResolver(perBundle), transitiveResolver(handleLevel)].filter((cb) => cb !== undefined);
  const staticIsExternal = staticTransitiveDecision(perBundle ?? handleLevel) === "external";
  /**
   * Externalization answers for this build, keyed by importer DIRECTORY rather than importer file.
   * Node resolves a bare specifier from the parent's directory — node_modules walk, `imports`,
   * `browser`, self-reference all start there — so every file in a package asks the same question,
   * and each ask is a rust round-trip plus a full resolve. A package of 500 files importing the
   * same 20 deps goes from 10 000 resolves to one per directory. The id is cached, not the result
   * object — rolldown gets a fresh one each time rather than a shared instance.
   */
  const externalized = new Map<string, Promise<string>>();

  /**
   * Externalize `target`, memoized per (importer directory, kind) — see {@link externalized}.
   *
   * Hoisted out of the handler, like the two below it: three closures capturing four variables each
   * were allocated on every resolve of every module in the graph, to be called at most once.
   */
  const externalTarget = async (
    ctx: ResolveIdCtx,
    target: string,
    importer: string | undefined,
    kind: ImportKind | undefined
  ): Promise<{ id: string; external: true }> => {
    if (importer === undefined) {
      return { id: portable(await externalIdFor(ctx, target, importer, externalIds, kind)), external: true };
    }
    const key = pathDirname(importer) + "\0" + (kind ?? "") + "\0" + target;
    let hit = externalized.get(key);
    if (hit === undefined) {
      hit = externalIdFor(ctx, target, importer, externalIds, kind).then(portable);
      externalized.set(key, hit);
    }
    return { id: await hit, external: true };
  };

  /** `null` hands an unaliased specifier back to normal resolution, which is what inlines it. */
  const bundleTarget = async (
    ctx: ResolveIdCtx,
    target: string,
    source: string,
    importer: string | undefined
  ): Promise<string | null> =>
    target === source ? null : ((await ctx.resolve(target, importer, { skipSelf: true }))?.id ?? target);

  /**
   * Inline `target`, or leave it a runtime import of it. `target` is the aliased path when an alias
   * matched and the original bare specifier otherwise, so the two share one decision.
   */
  const decide = async (
    ctx: ResolveIdCtx,
    target: string,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined
  ): Promise<{ id: string; external: true } | string | null> => {
    // `callbacks` is hoisted and usually empty — the loop over a fresh `[cb1, cb2]` allocated an
    // array on every resolve of every module in the graph, to iterate two `undefined`s.
    for (let i = 0; i < callbacks.length; ++i) {
      const decision = await (callbacks[i] as TransitivePackagesResolver)(source, importer);
      if (decision === "external") {
        return externalTarget(ctx, target, importer, kind);
      }
      if (decision === "bundle") {
        return bundleTarget(ctx, target, source, importer);
      }
    }
    return staticIsExternal ? externalTarget(ctx, target, importer, kind) : bundleTarget(ctx, target, source, importer);
  };

  return {
    name: "vite-plugin-precooked:externals",
    resolveId: {
      // Excluded in rust: relative (`./`, `../`), absolute (`/`), virtual
      // (`\0`). Only bare + `node:*` specifiers reach the handler.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined, extra?: { kind?: ImportKind }) {
        const kind = extra?.kind;
        // Ahead of every ownership rule below, because an alias says this specifier is not that package
        // any more — the same precedence vite's alias plugin has. Handled here rather than there because
        // rewriting a bare id to a path would hide it from this plugin's rust filter, and an aliased
        // dependency could then only ever be inlined. What remains for the chain is inline-vs-external.
        const target = aliasedTarget(aliases, source);
        if (target !== undefined) {
          return decide(this, target, source, importer, kind);
        }
        const entry = entries.get(source);
        if (entry !== undefined) {
          // Unless the entry IS the importer: a wrapper entry re-exporting the package it declares
          // (the only way to give a CJS-only package named ESM exports) would otherwise import itself.
          return entry === importer ? null : entry;
        }
        if (dependencies?.has(source)) {
          return crossBundleExternal(dependencies.entry(source));
        }
        if (isBuiltinFor(source)) {
          externalIds?.add(source);
          return { id: source, external: true };
        }
        const owner = siblingSpecifiers?.get(source);
        if (owner !== undefined && siblingEntry) {
          // Same treatment a declared `dependsOn` gets — the declaration only ever restated what the
          // sibling's own `entries` already said.
          return crossBundleExternal(await siblingEntry(source, owner));
        }
        return decide(this, source, source, importer, kind);
      },
    },
  };
}

/**
 * Externalize `source` against the **importer's** location — a bare external
 * anchors at the bundle dir and can hit a different copy (e.g. jsdom's nested
 * `whatwg-mimetype@5` vs top-level `@3`). Falls back to the bare specifier.
 */
async function externalize(
  ctx: ResolveIdCtx,
  source: string,
  importer: string | undefined,
  externalIds: Set<string> | undefined,
  kind: ImportKind | undefined
): Promise<{ id: string; external: true }> {
  return { id: await externalIdFor(ctx, source, importer, externalIds, kind), external: true };
}

/** The id {@link externalize} externalizes to. Split out so it can be memoized on its own. */
async function externalIdFor(
  ctx: ResolveIdCtx,
  source: string,
  importer: string | undefined,
  externalIds: Set<string> | undefined,
  kind: ImportKind | undefined
): Promise<string> {
  if (importer !== undefined) {
    // `skipSelf` is load-bearing, not decoration: this hook externalizes every
    // bare specifier, so re-entering it would recurse forever. Rolldown defaults
    // it to true, but nothing that guards an infinite loop should rely on a default.
    // `kind` forwarded, not defaulted: the artifact is ESM, so rolldown would otherwise pick the
    // `import` condition for a `require()` call site too — externalizing a dual package's ESM half
    // and then requiring it. That only loads at all because Node 22 permits `require()` of an ES
    // module, and it breaks outright under any loader that does not.
    const resolved = await ctx.resolve(source, importer, { skipSelf: true, kind });
    const id = resolved?.id;
    if (id !== undefined && isAbsoluteId(id)) {
      externalIds?.add(id);
      return id;
    }
  }
  externalIds?.add(source);
  return source;
}
