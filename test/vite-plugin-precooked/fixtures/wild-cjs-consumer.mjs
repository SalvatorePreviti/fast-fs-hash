import * as ns from "@precooked-fixtures/wild-cjs-pkg";
export const result = {
  greet: ns.default.greet(),
  leakedSlots: Object.keys(ns).filter((k) => k.startsWith("__")),
};
