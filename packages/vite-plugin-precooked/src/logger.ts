/**
 * Logger plumbing for the handle.
 *
 * Two parts of the public surface live here:
 *
 *  - {@link PrecookedDefaultLogger} — a real class users can `extend`
 *    to override one or two methods and keep the defaults for the rest.
 *    Useful when you want to capture structured events and forward them
 *    to a structured-logging system (pino, winston, datadog, …) without
 *    re-implementing the level branching.
 *  - The {@link PrecookedLogger} interface (defined in
 *    `define-bundles-types.ts`) — accepted as a duck-typed alternative
 *    for users who prefer to pass a plain object literal.
 *
 * Default-debug-logger semantics:
 *   - `PRECOOKED_DEBUG=1` (or any truthy non-empty value) in the
 *     environment + no user-provided `logger`: install a
 *     {@link PrecookedDefaultLogger} instance.
 *   - User-provided `logger` always wins; the env var has no effect
 *     when a logger is configured.
 *
 * The default logger emits one line per event with a structured prefix
 * (`[precooked]`) and a compact context dump. It writes to `console.error`,
 * not `console.log`: stderr is where build-tool diagnostics conventionally
 * live, and it doesn't pollute test reporters that read stdout.
 *
 * @internal Implementation file. The PUBLIC type re-export comes from
 * `index.ts`; do not import this file path from consumer code.
 */

import type { PrecookedLogger } from "./define-bundles-types.ts";

/**
 * Returns `true` if `logger.<level>` is a callable function — letting
 * callers branch once per build event instead of checking optionality
 * at every call site.
 *
 * @internal
 */
export function hasLoggerLevel(logger: PrecookedLogger | undefined, level: keyof PrecookedLogger): boolean {
  return logger !== undefined && typeof logger[level] === "function";
}

/**
 * `true` if `PRECOOKED_DEBUG` is set to a truthy non-empty string. Used
 * to gate the default logger when the user hasn't provided one.
 *
 * @internal
 */
export function defaultLoggerEnabled(): boolean {
  const v = process.env.PRECOOKED_DEBUG;
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

/**
 * Stringify a small context record for console output. Drops `undefined`
 * fields so single-value contexts read naturally (`name=foo` rather
 * than `name=foo durationMs=undefined ...`). Keeps the output one line.
 */
function formatContext(context: Record<string, unknown> | undefined): string {
  if (!context) {
    return "";
  }
  let out = "";
  for (const key of Object.keys(context)) {
    const v = context[key];
    if (v === undefined) {
      continue;
    }
    if (out.length > 0) {
      out += " ";
    }
    out += `${key}=${typeof v === "string" ? v : JSON.stringify(v)}`;
  }
  return out.length > 0 ? " " + out : "";
}

/**
 * Default logger used when `PRECOOKED_DEBUG=1` is set and the user
 * has not supplied a {@link PrecookedLogger}. All four levels write
 * one line each to `console.error`, prefixed by
 * `[precooked <level>]` and a compact context dump.
 *
 * Designed to be subclassable: each level is a plain (non-arrow)
 * method on the prototype, so a subclass can override one level and
 * `super.info(...)` to delegate. Example:
 *
 * ```ts
 * import { PrecookedDefaultLogger } from "vite-plugin-precooked";
 * import { metrics } from "./my-metrics.js";
 *
 * class MetricsLogger extends PrecookedDefaultLogger {
 *   override info(message: string, context?: Record<string, unknown>) {
 *     if (message === "build complete" && context?.durationMs != null) {
 *       metrics.histogram("precooked.build.duration_ms").observe(context.durationMs);
 *     }
 *     super.info(message, context);
 *   }
 * }
 *
 * definePrecookedBundles([…], { logger: new MetricsLogger() });
 * ```
 *
 * Users who prefer a structural / object-literal API can pass any
 * shape that satisfies {@link PrecookedLogger} — subclassing is not
 * required.
 */
export class PrecookedDefaultLogger implements PrecookedLogger {
  /** Per-line prefix; subclasses can override (e.g. include a request id). */
  protected prefix: string = "precooked";

  public debug(message: string, context?: Record<string, unknown>): void {
    console.error(`[${this.prefix} debug] ${message}${formatContext(context)}`);
  }

  public info(message: string, context?: Record<string, unknown>): void {
    console.error(`[${this.prefix} info] ${message}${formatContext(context)}`);
  }

  public warn(message: string, context?: Record<string, unknown>): void {
    console.error(`[${this.prefix} warn] ${message}${formatContext(context)}`);
  }

  public error(message: string, err: unknown, context?: Record<string, unknown>): void {
    const e = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[${this.prefix} error] ${message}${formatContext(context)}\n  ${e}`);
  }
}
