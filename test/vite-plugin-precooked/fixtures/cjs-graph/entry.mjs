// An ESM wrapper over a CJS graph — the shape a CJS-only package needs to expose named exports to a
// bundler. It is also what flips condition selection for everything below it.

// Imported from ESM, so default resolution takes their `import` half: the specifiers that show whether
// `cjsResolution` reached past the package that asked for it. The subpath too, since naming a package
// is meant to cover those.
export { half as untouched } from "dual-untouched";
export { half as untouchedSub } from "dual-untouched/sub";
// Reached by `require` from the CJS half of the graph, so it wants the `require` condition.
export { half } from "./index.js";
