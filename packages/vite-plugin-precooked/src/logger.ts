import type { PrecookedLogger } from "./define-bundles-types.ts";

/** True if `PRECOOKED_DEBUG` is set to a truthy non-empty value. */
export function defaultLoggerEnabled(): boolean {
  const v = process.env.PRECOOKED_DEBUG;
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

/** One-line `key=value` context dump; skips undefined values. */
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
 * Default logger when `PRECOOKED_DEBUG` is set and no user logger was supplied.
 * One `console.error` line per event; subclass a level and call `super`, or pass
 * any object matching {@link PrecookedLogger}.
 */
export class PrecookedDefaultLogger implements PrecookedLogger {
  /** Bracketed tag on every line; override in a subclass to retag the output. */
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
