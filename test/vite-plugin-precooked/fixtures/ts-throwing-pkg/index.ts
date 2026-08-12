// A TypeScript source file that exports an interface alongside a
// throwing function. Type-only declarations get stripped at build time;
// the source map must compensate so the throw still maps to its
// original line in this file. The `throw` is on line 15 — that's what
// the stack-trace test asserts.

export interface ExplodeOptions {
  message: string;
  code?: number;
}

export type ExplodeResult = never;

export function tsExplode(opts: ExplodeOptions): ExplodeResult {
  throw new Error(opts.message);
}
