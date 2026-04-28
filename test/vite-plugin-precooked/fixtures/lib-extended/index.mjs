export { Base, makeBase } from "../lib-base/index.mjs";

export const Extended = {
  tier: "extended",
  features: ["alpha", "beta", "gamma", "delta"],
};

export function makeExtended() {
  return { ...Extended };
}
