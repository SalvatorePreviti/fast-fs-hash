import type { Logger, ResolvedConfig } from "vite";
import type { PreBundleLogMessage } from "./messages";

export const LOG_PREFIX = "[pre-bundle]";

/** Log level setting: includes {@link LogLevel} values plus `"silent"`. */
export type PreBundleLogLevel = "info" | "warn" | "error" | "silent";

/** Numeric precedence for level comparison. Higher = more restrictive. */
const _levelValues = { info: 0, warn: 1, error: 2, silent: 3 } as const;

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

  /** Whether info-level messages are enabled. */
  public get infoEnabled(): boolean {
    return this.logLevel === "info";
  }

  /** Whether warn-level messages are enabled. */
  public get warnEnabled(): boolean {
    const l = this.logLevel;
    return l === "info" || l === "warn";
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
      viteLogger[msg.level](text, { timestamp: true });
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

  /** Upgrade from console to Vite's logger and adopt its log level. */
  public attachViteConfig(cfg: ResolvedConfig): void {
    this._viteLogger = cfg.logger;
    if (cfg.logLevel) {
      this.logLevel = cfg.logLevel as PreBundleLogLevel;
    }
  }
}
