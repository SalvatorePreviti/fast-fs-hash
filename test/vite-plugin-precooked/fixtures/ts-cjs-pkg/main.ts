// No `default` export, and the package.json has no `"type": "module"` — the shape
// every TypeScript monorepo package aliased to source has.
export * from "./values.ts";

export const TS_CJS_TAG = "ts-cjs-pkg";
