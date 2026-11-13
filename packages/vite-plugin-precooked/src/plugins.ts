import { createRequire, isBuiltin } from "node:module";
import { dirname as pathDirname, resolve as pathResolve } from "node:path";

import type { ImportKind } from "./conditions.ts";
import { resolveConditionOverride } from "./conditions.ts";
import type {
  CjsResolutionOption,
  CjsResolutionResolver,
  PrecookedAlias,
  PrecookedImportHook,
  PrecookedImportPlacement,
  PrecookedTarget,
  ResolvedConditions,
  TransitivePackagesDecision,
  TransitivePackagesOption,
  TransitivePackagesResolver,
} from "./define-bundles-types.ts";
// Type-only, so the `packageNameOf` value import the other way is not a runtime cycle.
import type { SiblingPackage } from "./dependency-graph.ts";
import type { IntrinsicsParser } from "./intrinsics.ts";
import { buildIntrinsicsBanner, intrinsicsRuntime, REQUIRE_LOCAL_BANNER, requireRewrites } from "./intrinsics.ts";
import {
  INTRINSICS_CODE_RE,
  INTRINSICS_FILE_RE,
  importSpecifier,
  isAbsoluteId,
  isCjsSource,
  isNodeBuiltin,
  NOT_BARE_ID,
  relativeUnder,
} from "./path-utils.ts";

/** Native rust MagicString ctor (`RolldownMagicString`), when available. */
type MagicStringCtor = new (source: string) => {
  prepend(content: string): unknown;
  overwrite(start: number, end: number, content: string): unknown;
};

export function buildIntrinsicsPlugin(MagicString?: MagicStringCtor) {
  return {
    name: "vite-plugin-precooked:intrinsics",
    transform: {
      // Run in rust pre-handler: `code` skips files with no intrinsic tokens; a `\0` id is a module
      // rolldown generates, with no file to name.
      // oxlint-disable-next-line no-control-regex -- `\0` marks generated ids, by rollup convention.
      filter: { id: { include: INTRINSICS_FILE_RE, exclude: /^\x00/ }, code: INTRINSICS_CODE_RE },
      handler(
        this: IntrinsicsParser,
        code: string,
        id: string,
        meta: { moduleType: string },
      ): { code: unknown; map?: null } | null {
        // Extension alone: rolldown classifies a `.js` by syntax, a verdict this hook cannot see, so the
        // package `type` is not consulted. It picks only whether the meta chains to the chunk's `import.meta`.
        const banner = buildIntrinsicsBanner(code, id, isCjsSource(id, undefined));
        if (banner === null) {
          return null;
        }
        const edits = requireRewrites(code, this, meta.moduleType);
        const head = edits === null ? banner : banner + REQUIRE_LOCAL_BANNER;
        if (MagicString) {
          const ms = new MagicString(code);
          ms.prepend(head);
          if (edits !== null) {
            for (const [start, end, text] of edits) {
              ms.overwrite(start, end, text);
            }
          }
          return { code: ms };
        }
        let out = head;
        let at = 0;
        if (edits !== null) {
          for (const [start, end, text] of edits) {
            out += code.slice(at, start) + text;
            at = end;
          }
        }
        return { code: out + code.slice(at), map: null };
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
export function buildNativeAddonPlugin(externalIds?: Set<string>) {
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
      filter: { id: NOT_BARE_ID },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined, extra?: { kind?: ImportKind }) {
        for (let i = 0, len = aliases.length; i < len; ++i) {
          const { find, replacement } = aliases[i] as PrecookedAlias;
          const aliased = applyAlias(source, find, replacement);
          if (aliased !== undefined) {
            // `skipSelf` guards the loop: the replacement may still match this same alias. Returned whole, as
            // the externals plugin may have made it external, resolved by the call site's kind.
            return (await this.resolve(aliased, importer, { skipSelf: true, kind: extra?.kind })) ?? aliased;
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
export function packageNameOf(id: string): string {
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
      filter: { id: { exclude: NOT_BARE_ID } },
      async handler(
        source: string,
        importer: string | undefined,
        extra?: { kind?: ImportKind },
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
    options?: { skipSelf?: boolean; kind?: ImportKind | undefined },
  ): Promise<ResolvedTarget | null>;
}

/** What a resolve answers, as rolldown's `this.resolve` gives it (the fields this plugin reads or passes on). */
interface ResolvedTarget {
  id: string;
  external?: boolean | "absolute" | "relative";
}

export interface BuildExternalsPluginOptions {
  /** This bundle's name. */
  name: string;
  /** Composed handle + bundle aliases. Applied to bare specifiers here, not in the alias plugin. */
  aliases: readonly PrecookedAlias[];
  /** Directory the artifact is written to — what a relative external is resolved against. */
  outDir: string;
  /**
   * The handle's cache directory. A sibling bundle's proxy lives in ITS own directory under this one,
   * so this is the root the relative import has to be computed within — `outDir`'s parent is only
   * that bundle, and a proxy outside it would fall back to an absolute path.
   */
  cacheDir: string;
  /** An external under this root is emitted relative to {@link outDir}; anything else stays absolute. */
  projectRoot: string;
  /**
   * Selects what counts as a built-in. Under `"node"` a bare `fs` is one; under `"browser"` it is the
   * npm shim a browser build is meant to bundle, so only the unambiguous `node:` prefix qualifies.
   */
  target: PrecookedTarget;
  /**
   * Specifier -> owning bundle, for every specifier a sibling declares that this bundle does not
   * declare itself. Importing one externalizes to that sibling rather than falling through to node
   * resolution, which lands on the package's real (usually unbuilt) `dist/` and yields a second copy
   * nothing reports.
   *
   * Declared `entries` keys only — a sibling's *expanded* subpaths would need that sibling built to
   * enumerate, and nothing here may require another bundle to have been built first.
   */
  siblingSpecifiers?: ReadonlyMap<string, string> | undefined;
  /**
   * Resolves one of {@link siblingSpecifiers} to that bundle's proxy path, making the edge without
   * anyone declaring it. Absent leaves those specifiers to the rules below.
   */
  siblingEntry?: ((specifier: string, owner: string) => Promise<string>) | undefined;
  /** Sees each placement, and may reject or move it — see {@link PrecookedBundleConfig.onImport}. */
  onImport?: PrecookedImportHook | undefined;
  /**
   * Package name -> the sibling owning it, for specifiers reaching INSIDE one. See
   * `siblingPackagesFor`.
   */
  siblingPackages?: ReadonlyMap<string, SiblingPackage> | undefined;
  /**
   * Resolves a module *inside* a sibling's package to that sibling's proxy path, given the file the
   * specifier resolved to here. `undefined` when the owner's build cannot reach that module, which
   * leaves it to the rules below.
   */
  siblingModule?: ((specifier: string, owner: string, file: string) => Promise<string | undefined>) | undefined;
  /**
   * A deep import of a sibling's package that had to be inlined after all — a second copy of it, which
   * nothing downstream can detect. Called once per specifier.
   */
  onUndeclaredSubpath?: ((specifier: string, owner: string, reason: string) => void) | undefined;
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
 * 2. External: `node:*` built-ins. Above the next rule because a built-in is one instance the runtime
 *    hands out, so a sibling declaring one cannot produce the second copy rule 3 exists to catch.
 * 3. External: a sibling bundle's specifier, to that sibling's node entry. See
 *    {@link BuildExternalsPluginOptions.siblingEntry}.
 * 4. External: a module *inside* a package a sibling owns, to that sibling's proxy for it. Same rule
 *    as 3 — a package is one instance whichever of its files you ask for — and the reason it is
 *    separate is only that it needs the owner's cherry-pick to name the module. See
 *    {@link BuildExternalsPluginOptions.siblingModule}.
 * 5. Per-bundle `transitivePackages` callback (if function).
 * 6. Handle-level `transitivePackages` callback (if function).
 * 7. Static fallback (per-bundle ?? handle-level ?? "external").
 *
 * Every rule reports its answer to `onImport` before returning it, and takes that hook's override in
 * place of its own — see {@link BuildExternalsPluginOptions.onImport}. It is last because it is the
 * only rule that knows what the others decided; putting it first would make it guess.
 *
 * `entries` — anyone's — outranks `transitivePackages`, which is why rule 3 sits above the callbacks:
 * a declared entry is not a transitive package, it is a stated override of what that specifier means.
 * A blanket `transitivePackages: "bundle"` is a policy for the packages nobody named, and letting it
 * answer for a named one is how a second copy gets inlined with nothing to report it. To keep your own
 * copy anyway, declare the specifier in this bundle's `entries` and rule 1 takes it.
 */
export function buildExternalsPlugin(opts: BuildExternalsPluginOptions) {
  const { perBundle, handleLevel, externalIds, siblingSpecifiers, siblingEntry, aliases } = opts;
  const { outDir, projectRoot, siblingPackages, siblingModule, onUndeclaredSubpath } = opts;
  const onImport = opts.onImport;
  /**
   * Report a placement and return what the hook wants done with it, or `undefined` for "as decided".
   *
   * `undefined` when there is no hook, so the whole mechanism costs one null check per resolve: this
   * sits on the resolve path of every module in the graph, and the info object exists only if someone
   * is going to read it.
   */
  const report =
    onImport === undefined
      ? undefined
      : (
          placement: PrecookedImportPlacement,
          specifier: string,
          importer: string | undefined,
          owner: string | undefined,
        ) => onImport({ specifier, importer, bundle: opts.name, placement, owner }) ?? undefined;
  /** Deep imports already answered for, so one specifier costs one resolve and warns at most once. */
  const deepSiblings = siblingPackages === undefined ? undefined : new Map<string, Promise<string | undefined>>();
  /** One place for both cross-bundle rules, so the relative-id reasoning cannot drift between them. */
  const crossBundleExternal = (file: string): { id: string; external: true } => {
    // Relative, unlike every other external here: the proxy lives in its own bundle's generation
    // directory beside this one, so the two always move together and an absolute path would be the one
    // thing pinning an otherwise self-contained bundle to the machine that built it.
    const id = relativeUnder(opts.cacheDir, outDir, file) ?? file;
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
   * Outside it — a linked package, another node_modules root — absolute is the only stable answer, spelled
   * for a node artifact's import by {@link importSpecifier}; vite resolves a browser artifact's paths itself.
   */
  const portable = (id: string, kind: ImportKind | undefined): string => {
    const rel = relativeUnder(projectRoot, outDir, id);
    if (rel === undefined) {
      if (kind === "require-call" || opts.target !== "node") {
        return id;
      }
      const specifier = importSpecifier(id);
      if (specifier !== id) {
        externalIds?.add(specifier);
      }
      return specifier;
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
    kind: ImportKind | undefined,
  ): Promise<{ id: string; external: true }> => {
    if (importer === undefined) {
      return { id: portable(await externalIdFor(ctx, target, importer, externalIds, kind), kind), external: true };
    }
    const key = pathDirname(importer) + "\0" + (kind ?? "") + "\0" + target;
    let hit = externalized.get(key);
    if (hit === undefined) {
      hit = externalIdFor(ctx, target, importer, externalIds, kind).then((id) => portable(id, kind));
      externalized.set(key, hit);
    }
    return { id: await hit, external: true };
  };

  /**
   * The owner's proxy for a module *inside* a package a sibling declares, or `undefined` when this
   * specifier is nobody else's — the common answer, and the only one on the hot path.
   *
   * Memoized on the specifier alone, not on the importer's directory like {@link externalized}: the
   * owner bundle IS the single instance of that package, so where the ask came from cannot change
   * which one answers. That also makes the warning below fire once rather than per importing file.
   */
  const deepSibling = async (
    ctx: ResolveIdCtx,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined,
  ): Promise<string | undefined> => {
    const sibling = (siblingPackages as ReadonlyMap<string, SiblingPackage>).get(packageNameOf(source));
    if (sibling === undefined) {
      return undefined;
    }
    let hit = (deepSiblings as Map<string, Promise<string | undefined>>).get(source);
    if (hit === undefined) {
      hit = resolveDeepSibling(ctx, source, importer, kind, sibling);
      (deepSiblings as Map<string, Promise<string | undefined>>).set(source, hit);
    }
    return hit;
  };

  const resolveDeepSibling = async (
    ctx: ResolveIdCtx,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined,
    sibling: SiblingPackage,
  ): Promise<string | undefined> => {
    const owner = sibling.owner;
    const fail = (reason: string): undefined => {
      onUndeclaredSubpath?.(source, owner, reason);
      return undefined;
    };
    if (!sibling.cherry || siblingModule === undefined) {
      return fail(`bundle ${JSON.stringify(owner)} does not set \`subpaths\`, so it cannot serve one`);
    }
    const file =
      importer === undefined ? undefined : (await ctx.resolve(source, importer, { skipSelf: true, kind }))?.id;
    if (file === undefined || !isAbsoluteId(file)) {
      return fail("it does not resolve to a file here");
    }
    return (await siblingModule(source, owner, file)) ?? fail(`bundle ${JSON.stringify(owner)} does not reach it`);
  };

  /**
   * `null` hands an unaliased specifier back to normal resolution, which is what inlines it. An aliased one is
   * resolved by the call site's kind (a `require()` gets a dual package's require half), and returned whole.
   */
  const bundleTarget = async (
    ctx: ResolveIdCtx,
    target: string,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined,
  ): Promise<ResolvedTarget | string | null> =>
    target === source ? null : ((await ctx.resolve(target, importer, { skipSelf: true, kind })) ?? target);

  /**
   * Report a placement one of the ownership rules already settled, and return the hook's replacement
   * for it — or `undefined` to let that rule's own answer stand, which is the answer with no hook.
   */
  const hooked = (
    ctx: ResolveIdCtx,
    placement: PrecookedImportPlacement,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined,
    owner: string | undefined,
  ): Promise<ResolvedTarget | string | null> | undefined => {
    const override = report?.(placement, source, importer, owner);
    if (override === undefined) {
      return undefined;
    }
    return override === "external"
      ? externalTarget(ctx, source, importer, kind)
      : bundleTarget(ctx, source, source, importer, kind);
  };

  /**
   * Inline `target`, or leave it a runtime import of it. `target` is the aliased path when an alias
   * matched and the original bare specifier otherwise, so the two share one decision.
   */
  const decide = async (
    ctx: ResolveIdCtx,
    target: string,
    source: string,
    importer: string | undefined,
    kind: ImportKind | undefined,
  ): Promise<ResolvedTarget | string | null> => {
    let external = staticIsExternal;
    // `callbacks` is hoisted and usually empty — the loop over a fresh `[cb1, cb2]` allocated an
    // array on every resolve of every module in the graph, to iterate two `undefined`s.
    for (let i = 0; i < callbacks.length; ++i) {
      const decision = await (callbacks[i] as TransitivePackagesResolver)(source, importer);
      if (decision === "external" || decision === "bundle") {
        external = decision === "external";
        break;
      }
    }
    if (report !== undefined) {
      const override = report(external ? "external" : "inline", source, importer, undefined);
      if (override !== undefined) {
        external = override === "external";
      }
    }
    return external ? externalTarget(ctx, target, importer, kind) : bundleTarget(ctx, target, source, importer, kind);
  };

  return {
    name: "vite-plugin-precooked:externals",
    resolveId: {
      // Excluded in rust: every id that is not bare (NOT_BARE_ID). Only bare + `node:*` specifiers reach the handler.
      filter: { id: { exclude: NOT_BARE_ID } },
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
          if (entry === importer) {
            return null;
          }
          return hooked(this, "entry", source, importer, kind, undefined) ?? entry;
        }
        if (isBuiltinFor(source)) {
          const moved = hooked(this, "builtin", source, importer, kind, undefined);
          if (moved !== undefined) {
            return moved;
          }
          externalIds?.add(source);
          return { id: source, external: true };
        }
        const owner = siblingSpecifiers?.get(source);
        if (owner !== undefined && siblingEntry) {
          return (
            hooked(this, "sibling", source, importer, kind, owner) ??
            crossBundleExternal(await siblingEntry(source, owner))
          );
        }
        // Only a specifier with a subpath can be reaching inside someone else's package; the bare
        // name is rule 3's, and it already answered.
        if (deepSiblings !== undefined && source.indexOf("/", 1) !== -1) {
          const deep = await deepSibling(this, source, importer, kind);
          if (deep !== undefined) {
            const deepOwner = siblingPackages?.get(packageNameOf(source))?.owner;
            return hooked(this, "sibling", source, importer, kind, deepOwner) ?? crossBundleExternal(deep);
          }
        }
        return decide(this, source, source, importer, kind);
      },
    },
  };
}

/**
 * Throw when `source` is one this bundle declared it may not import.
 *
 * The importer is in the message because it is the only actionable half: the specifier says what got
 * in, and only the file says how.
 */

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
  kind: ImportKind | undefined,
): Promise<{ id: string; external: true }> {
  return { id: await externalIdFor(ctx, source, importer, externalIds, kind), external: true };
}

/** The id {@link externalize} externalizes to. Split out so it can be memoized on its own. */
async function externalIdFor(
  ctx: ResolveIdCtx,
  source: string,
  importer: string | undefined,
  externalIds: Set<string> | undefined,
  kind: ImportKind | undefined,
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
