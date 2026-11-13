// ESM syntax (`export`) plus bare `require` usage: rolldown parses this as a module, so nothing
// provides `require` — the intrinsics' per-file `require` is the only thing that can.
const dep = require("./dep.cjs");

// `require` as a VALUE, not a call — define rewrites property accesses, so this one needs the binding.
const aliased = require;
const viaAlias = aliased("./dep.cjs");

// `require.resolve`: define rewrites it in a file with no edits; here the rename to the file's own `require` does.
const resolved: string = require.resolve("./dep.cjs");

// COMPUTED: nothing can inline this, so it needs a real `require` binding at runtime.
const computed = require(process.env.PRECOOKED_PROBE_MISSING ?? "./dep.cjs");

export const value: string = dep.value;
export const aliasValue: string = viaAlias.value;
export const resolvedEndsWith: boolean = resolved.endsWith("dep.cjs");
export const computedValue: string = computed.value;
