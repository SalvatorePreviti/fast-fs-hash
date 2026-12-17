import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder of the dist artifacts, or `src/` when running unbundled: this module stays beside index.ts for it. */
export const DIST_DIR = dirname(fileURLToPath(import.meta.url));
