import { formatBytes } from "./utils";

/** Log severity level. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Union of all log message keys emitted by the plugin.
 * Can be used in a `switch` to handle messages by type.
 */
export type LogMessageKey =
  | "cache-cleared"
  | "cache-hit"
  | "build-complete"
  | "build-failed"
  | "resolve-failed"
  | "duplicate-specifier"
  | "watch-rebuild"
  | "watch-rebuild-failed"
  | "debug-resolve"
  | "debug-load";

/**
 * Base interface for all structured log messages emitted by the plugin.
 * Each message carries a {@link level}, a unique {@link key}, and a
 * {@link toString} override that returns the formatted string.
 *
 * Implement this interface to create custom log messages that work
 * with the plugin's logger infrastructure.
 */
export interface PreBundleLogMessage {
  /** Severity level — determines which console/Vite logger method is used. */
  readonly level: LogLevel;
  /** Unique discriminant for programmatic handling via `switch`. */
  readonly key: LogMessageKey | (string & {});
  /** Returns the human-readable log string. */
  toString(): string;
}

/** Emitted when the disk cache is cleared. */
export class CacheClearedMessage implements PreBundleLogMessage {
  public readonly level = "info" as const;
  public readonly key = "cache-cleared" as const;
  public constructor(public readonly cacheDir: string) {}
  public toString(): string {
    return `Cache cleared: ${this.cacheDir}`;
  }
}

/** Emitted when a cached build is reused (cache hit). */
export class CacheHitMessage implements PreBundleLogMessage {
  public readonly level = "info" as const;
  public readonly key = "cache-hit" as const;
  public constructor(public readonly packageName: string) {}
  public toString(): string {
    return `Using cached build for ${this.packageName}`;
  }
}

/** Emitted after a package build completes successfully. */
export class BuildCompleteMessage implements PreBundleLogMessage {
  public readonly level = "info" as const;
  public readonly key = "build-complete" as const;
  public constructor(
    public readonly packageName: string,
    public readonly buildTimeMs: number,
    public readonly moduleCount: number,
    public readonly bundleSize: number,
    public readonly watching: boolean
  ) {}
  public toString(): string {
    const suffix = this.watching ? " (watching)" : "";
    return `Built ${this.packageName} in ${this.buildTimeMs.toFixed(0)}ms — ${this.moduleCount} modules, ${formatBytes(this.bundleSize)}${suffix}`;
  }
}

/** Emitted when a package build fails. */
export class BuildFailedMessage implements PreBundleLogMessage {
  public readonly level = "error" as const;
  public readonly key = "build-failed" as const;
  public constructor(
    public readonly packageName: string,
    public readonly error: Error
  ) {}
  public toString(): string {
    return `Build failed for ${this.packageName}: ${this.error.message}`;
  }
}

/** Emitted when a package cannot be resolved via `require.resolve`. */
export class ResolveFailedMessage implements PreBundleLogMessage {
  public readonly level = "warn" as const;
  public readonly key = "resolve-failed" as const;
  public constructor(public readonly packageName: string) {}
  public toString(): string {
    return `Could not resolve "${this.packageName}". Provide an explicit "entryPoint". Skipping.`;
  }
}

/** Emitted when multiple packages claim the same import specifier. */
export class DuplicateSpecifierMessage implements PreBundleLogMessage {
  public readonly level = "warn" as const;
  public readonly key = "duplicate-specifier" as const;
  public constructor(public readonly specifier: string) {}
  public toString(): string {
    return `Duplicate specifier "${this.specifier}" — each must map to exactly one package. Skipping.`;
  }
}

/** Emitted when a watched package finishes an incremental rebuild. */
export class WatchRebuildMessage implements PreBundleLogMessage {
  public readonly level = "info" as const;
  public readonly key = "watch-rebuild" as const;
  public constructor(public readonly packageName: string) {}
  public toString(): string {
    return `Rebuilt ${this.packageName}`;
  }
}

/** Emitted when a watch-mode rebuild fails. */
export class WatchRebuildFailedMessage implements PreBundleLogMessage {
  public readonly level = "error" as const;
  public readonly key = "watch-rebuild-failed" as const;
  public constructor(
    public readonly packageName: string,
    public readonly error: Error
  ) {}
  public toString(): string {
    return `Watch rebuild failed for ${this.packageName}: ${this.error.message}`;
  }
}

/** Emitted (at debug level) when an import is resolved to a bundle or virtual proxy. */
export class DebugResolveMessage implements PreBundleLogMessage {
  public readonly level = "debug" as const;
  public readonly key = "debug-resolve" as const;
  public constructor(
    public readonly source: string,
    public readonly resolved: string
  ) {}
  public toString(): string {
    return `resolve ${this.source} → ${this.resolved}`;
  }
}

/** Emitted (at debug level) when a bundle or virtual proxy module is loaded. */
export class DebugLoadMessage implements PreBundleLogMessage {
  public readonly level = "debug" as const;
  public readonly key = "debug-load" as const;
  public constructor(
    public readonly id: string,
    public readonly type: "bundle" | "proxy"
  ) {}
  public toString(): string {
    return `load ${this.type}: ${this.id}`;
  }
}
