// Black-box test: the namespace import must contain only the package's
// own exports. No synthetic `__precook_*` keys, no internal noise.
import * as ns from "@precooked-fixtures/lib-base";

export const result = {
  keys: Object.keys(ns).sort(),
};
