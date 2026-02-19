import { compute_66 } from "../g0/mod_66.js";
import { compute_110 } from "../g0/mod_110.js";
import { compute_166 } from "../g1/mod_166.js";

export function compute_332(x) {
  let result = x + 332;
  result += compute_166(x);
  result += compute_110(x);
  result += compute_66(x);
  return result;
}

export const DATA_332 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 332) }));
