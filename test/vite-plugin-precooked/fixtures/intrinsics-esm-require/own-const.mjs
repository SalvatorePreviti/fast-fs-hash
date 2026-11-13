import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";

export const ownConst = require(name).value;
