import type { Logger, ResolvedConfig } from "vite";
import type { PreBundleLogMessage } from "./messages";

export const LOG_PREFIX = "[pre-bundle]";

/**
 * Log level setting: includes {@link LogLevel} values plus `"debug"` and `"silent"`.
 *
 * The `"debug"` level emits extra diagnostics (e.g. module resolution and loading).
 * It is **never** auto-enabled — even when Vite is set to `"info"` or lower. Set
 * it explicitly via `instance.logger.logLevel = "debug"` or override {@link VitePreBundle.createLogger}.
 */
export type PreBundleLogLevel = "debug" | "info" | "warn" | "error" | "silent";

/** Numeric precedence for level comparison. Higher = more restrictive. */
const _levelValues = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 } as const;

/**
 * Logger that dispatches to either Vite's logger (after config resolution)
 * or the console (standalone mode). Messages below the configured
 * {@link logLevel} are silently dropped.
 *
 * After {@link attachViteConfig} is called, the level is automatically
 * set from the resolved Vite / Vitest config.
 */
export class PreBundleLogHandler {
  private _viteLogger: Logger | null = null;

  /** Active log level. Messages with a lower severity are discarded. */
  public logLevel: PreBundleLogLevel = "info";

  /** Whether debug-level messages are enabled. Must be explicitly set; never auto-detected. */
  public get debugEnabled(): boolean {
    return this.logLevel === "debug";
  }

  /** Whether info-level messages are enabled. */
  public get infoEnabled(): boolean {
    const l = this.logLevel;
    return l === "debug" || l === "info";
  }

  /** Whether warn-level messages are enabled. */
  public get warnEnabled(): boolean {
    const l = this.logLevel;
    return l === "debug" || l === "info" || l === "warn";
  }

  /** Whether error-level messages are enabled. */
  public get errorEnabled(): boolean {
    return this.logLevel !== "silent";
  }

  /** Whether all output is suppressed. */
  public get silent(): boolean {
    return this.logLevel === "silent";
  }

  /** Dispatches a log message to the active backend (Vite logger or console). */
  public log(msg: PreBundleLogMessage): void {
    if (_levelValues[this.logLevel] > _levelValues[msg.level]) {
      return;
    }
    const text = `${LOG_PREFIX} ${msg}`;
    const viteLogger = this._viteLogger;
    if (viteLogger) {
      // Vite's logger only has info/warn/error — map "debug" to "info".
      const viteLevel = msg.level === "debug" ? "info" : msg.level;
      viteLogger[viteLevel](text, { timestamp: true });
      return;
    }
    if (msg.level === "error") {
      console.error(text);
    } else if (msg.level === "warn") {
      console.warn(text);
    } else {
      console.log(text);
    }
  }

  /**
   * Upgrade from console to Vite's logger and adopt its log level.
   * Never auto-enables `"debug"` — if Vite is set to a low log level
   * the plugin adopts `"info"` at most. Set `logLevel = "debug"` explicitly
   * to enable debug output.
   */
  public attachViteConfig(cfg: ResolvedConfig): void {
    this._viteLogger = cfg.logger;
    if (cfg.logLevel && this.logLevel !== "debug") {
      // Map Vite's log level to ours, but clamp to "info" minimum (never auto-debug)
      const viteLevel = cfg.logLevel as string;
      if (viteLevel === "warn" || viteLevel === "error" || viteLevel === "silent") {
        this.logLevel = viteLevel as PreBundleLogLevel;
      } else {
        this.logLevel = "info";
      }
    }
  }
}
