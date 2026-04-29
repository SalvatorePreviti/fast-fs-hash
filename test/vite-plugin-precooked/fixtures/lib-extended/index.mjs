export { Base, makeBase } from "../lib-base/index.mjs";
export { bump, counter } from "../lib-base/mutable.mjs";

export const Extended = {
  tier: "extended",
  features: ["alpha", "beta", "gamma", "delta"],
};

export function makeExtended() {
  return { ...Extended };
}
