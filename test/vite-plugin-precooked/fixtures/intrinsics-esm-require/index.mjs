// An ESM file that makes its own `require` — the shape every ESM package reaching
// for a CJS-only dependency takes.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const requireIsFunction = typeof require === "function";
export const selfUrl = import.meta.url;
