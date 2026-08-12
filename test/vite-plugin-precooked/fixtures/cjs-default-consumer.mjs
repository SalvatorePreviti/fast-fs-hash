// A CJS package with named `exports.x =` keys STILL exposes `default =
// module.exports` under Node interop. This asserts the default directly
// (no `?? namespace` fallback), which is the regression the merge plugin fixes.
import def from "@precooked-fixtures/cjs-pkg";

export const result = {
  isObject: typeof def === "object" && def !== null,
  joined: def?.joined,
  helper: def?.helper,
};
