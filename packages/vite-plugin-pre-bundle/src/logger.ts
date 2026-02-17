import type { ResolvedConfig } from "vite";
import type { PreBundleLogger } from "./types";

export const LOG_PREFIX = "[pre-bundle]";

const _noop = (): void => {};

/**
 * Logger with precomputed dispatch — zero branching at call time.
 * Routes to user logger, Vite logger, console, or no-op depending on configuration.
 */
export class PluginLogger {
  public info: (msg: string) => void;
  public warn: (msg: string) => void;
  private _upgradeable: boolean;

  public constructor(userLogger: PreBundleLogger | false | null | undefined) {
    if (userLogger === null || userLogger === false) {
      this.info = _noop;
      this.warn = _noop;
      this._upgradeable = false;
    } else if (userLogger) {
      const infoFn = userLogger.info;
      const warnFn = userLogger.warn;
      this.info = infoFn ? (msg) => infoFn.call(userLogger, msg) : _noop;
      this.warn = warnFn ? (msg) => warnFn.call(userLogger, msg) : _noop;
      this._upgradeable = false;
    } else {
      this.info = (msg) => console.log(`${LOG_PREFIX} ${msg}`);
      this.warn = (msg) => console.warn(`${LOG_PREFIX} ${msg}`);
      this._upgradeable = true;
    }
  }

  /** Upgrade from console to Vite's logger after config resolution. */
  public attachViteConfig(cfg: ResolvedConfig): void {
    if (!this._upgradeable) {
      return;
    }
    const { logger } = cfg;
    this.info = (msg) => logger.info(`${LOG_PREFIX} ${msg}`, { timestamp: true });
    this.warn = (msg) => logger.warn(`${LOG_PREFIX} ${msg}`, { timestamp: true });
  }
}
