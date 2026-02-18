import type { FusedPackage } from "./core/FusedPackage";
import type { ViteFuse } from "./core/ViteFuse";
import { formatBytes } from "./utils/fs-utils";
import { errorMessage } from "./utils/utils";

/** Discriminated union of all event types for type-safe `switch(event.key)`. Derived automatically from {@link eventTypes}. */
export type FuseEventUnion = InstanceType<(typeof eventTypes)[keyof typeof eventTypes]>;

/** Log severity level. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Base interface for all structured events emitted by the plugin.
 *
 * Every event has a unique {@link key} discriminant and a back-reference
 * to the {@link owner} plugin instance. Events that relate to a specific
 * package also carry a {@link pkg} reference.
 *
 * When {@link level} is defined the event participates in the plugin's
 * logging pipeline — the logger formats it via {@link toString} and
 * dispatches to the active backend (Vite logger or console).
 *
 * Use `event.key` in a `switch` statement for type-safe programmatic handling.
 */
export interface FuseEvent {
  /** The plugin instance that emitted this event. */
  readonly owner: ViteFuse;
  /** The package this event relates to, if any. */
  readonly pkg?: FusedPackage | undefined;
  /** Unique discriminant for programmatic handling via `switch`. @see eventTypes */
  readonly key: string;
  /** When defined, the event participates in logging at this severity level. */
  readonly level?: LogLevel | undefined;
  /** Returns the human-readable log string used by the logger. Only called when {@link level} is defined. */
  toString(): string;
}

/**
 * Event that is associated with a specific {@link FusedPackage}.
 * Narrows the base {@link FuseEvent} to require a non-optional `pkg` reference.
 *
 * Package events are routed through {@link FusedPackage.emit} which
 * first invokes the per-package {@link FusedPackage.onEvent} handler,
 * then propagates to the owner {@link ViteFuse} event pipeline.
 */
export type FusePackageEvent = FuseEvent & { readonly pkg: FusedPackage };

/** Event whose {@link FuseEvent.level level} is `"debug"`. */
export type FuseDebugEvent = FusePackageEvent & { readonly level: "debug" };

/** Emitted when the disk cache is cleared. */
class CacheClearedEvent implements FuseEvent {
  public readonly pkg?: undefined;
  public readonly level = "info" as const;
  public readonly key = "cache-cleared" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly cacheDir: string
  ) {}
  public toString(): string {
    return `Cache cleared: ${this.cacheDir}`;
  }
}

/** Emitted when a bundle is loaded — either from cache or after a fresh build. */
class BundleLoadedEvent implements FusePackageEvent {
  public readonly level = "info" as const;
  public readonly key = "bundle-loaded" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly fromCache: boolean,
    public readonly buildTimeMs: number = 0,
    public readonly moduleCount: number = 0,
    public readonly bundleSize: number = 0,
    public readonly watching: boolean = false
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    const verb = this.fromCache ? "Loaded" : "Built";
    const timing = this.fromCache ? "from cache" : `in ${this.buildTimeMs.toFixed(0)}ms`;
    const suffix = this.watching ? " (watching)" : "";
    return `${verb} ${this.pkg.name} ${timing} — ${this.moduleCount} modules, ${formatBytes(this.bundleSize)}${suffix}`;
  }
}

/** Emitted when a package build fails. */
class BuildFailedEvent implements FusePackageEvent {
  public readonly level = "error" as const;
  public readonly key = "build-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly error: Error
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Build failed for ${this.pkg.name}: ${this.error.message}`;
  }
}

/** Emitted when a package cannot be resolved via `require.resolve`. */
class ResolveFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "resolve-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Could not resolve "${this.pkg.name}". Provide an explicit "entryPoint". Skipping.`;
  }
}

/** Emitted when multiple packages claim the same import specifier. */
class DuplicateSpecifierEvent implements FuseEvent {
  public readonly pkg?: undefined;
  public readonly level = "warn" as const;
  public readonly key = "duplicate-specifier" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly specifier: string
  ) {}
  public toString(): string {
    return `Duplicate specifier "${this.specifier}" — each must map to exactly one package. Skipping.`;
  }
}

/** Emitted when a watched package finishes an incremental rebuild. */
class WatchRebuildEvent implements FusePackageEvent {
  public readonly level = "info" as const;
  public readonly key = "watch-rebuild" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Rebuilt ${this.pkg.name}`;
  }
}

/** Emitted when a watch-mode rebuild fails. */
class WatchRebuildFailedEvent implements FusePackageEvent {
  public readonly level = "error" as const;
  public readonly key = "watch-rebuild-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly error: Error
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Watch rebuild failed for ${this.pkg.name}: ${this.error.message}`;
  }
}

/** Emitted when a user-provided callback (onBuildError, etc.) throws. */
class CallbackErrorEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "callback-error" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly callbackName: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `${this.callbackName} callback threw for ${this.pkg.name}: ${errorMessage(this.error)}`;
  }
}

/** Emitted when subpath export discovery fails for a package. */
class SubpathDiscoveryFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "subpath-discovery-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Subpath export discovery failed for ${this.pkg.name}: ${errorMessage(this.error)}. Subpath bundling disabled for this package.`;
  }
}

/** Emitted when a package.json file cannot be parsed. */
class PackageJsonParseFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "package-json-parse-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly filePath: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to parse ${this.filePath} for ${this.pkg.name}: ${errorMessage(this.error)}. Using main entry only.`;
  }
}

/** Emitted (at debug level) when an import is resolved to a bundle or virtual proxy. */
class DebugResolveEvent implements FusePackageEvent {
  public readonly level = "debug" as const;
  public readonly key = "debug-resolve" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly source: string,
    public readonly resolved: string
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `resolve ${this.source} → ${this.resolved}`;
  }
}

/** Emitted (at debug level) when a bundle or virtual proxy module is loaded. */
class DebugLoadEvent implements FusePackageEvent {
  public readonly level = "debug" as const;
  public readonly key = "debug-load" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly id: string,
    public readonly type: "bundle" | "proxy"
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `load ${this.type}: ${this.id}`;
  }
}

/** Emitted (at error level) when multiple entry points export the same name. */
class ConflictingExportEvent implements FusePackageEvent {
  public readonly level = "error" as const;
  public readonly key = "conflicting-export" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly exportName: string,
    public readonly source1: string,
    public readonly source2: string
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Conflicting export "${this.exportName}" in ${this.pkg.name}: defined in both "${this.source1}" and "${this.source2}". The first definition wins.`;
  }
}

/** Emitted when a cache input file cannot be stat'd. */
class CacheStatFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "cache-stat-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly filePath: string
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Could not stat input file ${this.filePath} for ${this.pkg.name}, not writing cache metadata`;
  }
}

/** Emitted when cache metadata cannot be written to disk. */
class CacheWriteFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "cache-write-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly filePath: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to write cache metadata for ${this.pkg.name} to ${this.filePath}: ${errorMessage(this.error)}`;
  }
}

/** Emitted when cached subpath metadata cannot be loaded. */
class CacheLoadFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "cache-load-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to load cached subpath metadata for ${this.pkg.name}: ${errorMessage(this.error)}`;
  }
}

/** Emitted when a package.json exports field entry cannot be parsed. */
class ExportsFieldParseFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "exports-field-parse-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly entryKey: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to parse exports field entry "${this.entryKey}" for ${this.pkg.name}: ${errorMessage(this.error)}`;
  }
}

/** Emitted when a subpath module's exports cannot be preloaded during the build. */
class SubpathPreloadFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "subpath-preload-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly specifier: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to preload exports for subpath ${this.specifier}: ${errorMessage(this.error)}. Using namespace destructuring fallback.`;
  }
}

/** Emitted when export metadata cannot be collected for a module. */
class ExportMetadataFailedEvent implements FusePackageEvent {
  public readonly level = "warn" as const;
  public readonly key = "export-metadata-failed" as const;
  public constructor(
    public readonly owner: ViteFuse,
    public readonly pkg: FusedPackage,
    public readonly moduleId: string,
    public readonly error: unknown
  ) {}
  public get packageName(): string {
    return this.pkg.name;
  }
  public toString(): string {
    return `Failed to collect export metadata for module ${this.moduleId}: ${errorMessage(this.error)}`;
  }
}

/**
 * Namespace-style object containing all event constructors.
 *
 * Users can override individual constructors to customise behaviour:
 * ```ts
 * eventTypes.BundleLoadedEvent = class extends eventTypes.BundleLoadedEvent {
 *   toString() { return `custom: ${this.pkg.name}`; }
 * };
 * ```
 */
export const eventTypes = {
  CacheClearedEvent,
  BundleLoadedEvent,
  BuildFailedEvent,
  ResolveFailedEvent,
  DuplicateSpecifierEvent,
  WatchRebuildEvent,
  WatchRebuildFailedEvent,
  CallbackErrorEvent,
  SubpathDiscoveryFailedEvent,
  PackageJsonParseFailedEvent,
  ConflictingExportEvent,
  CacheStatFailedEvent,
  CacheWriteFailedEvent,
  CacheLoadFailedEvent,
  ExportsFieldParseFailedEvent,
  SubpathPreloadFailedEvent,
  ExportMetadataFailedEvent,
  DebugResolveEvent,
  DebugLoadEvent,
};
