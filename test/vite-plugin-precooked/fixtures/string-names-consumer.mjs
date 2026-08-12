// biome-ignore-all lint/performance/noDynamicNamespaceImportAccess: the
// keys are non-identifier ESM string-names; static access is impossible.

import * as ns from "@precooked-fixtures/lib-string-names";

export const result = {
  keys: Object.keys(ns).sort(),
  greeting: ns.greeting,
  kebab: ns["kebab-case"],
  spaced: ns["name with space"],
};
