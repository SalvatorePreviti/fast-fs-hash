// `require` as an export name, beside the module's own `require` called with a computed specifier.
export * as require from "./dep.cjs";
const name = process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs";
export const value = require(name).value;
