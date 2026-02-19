import { compute_66 } from "../g0/mod_66.js";
import { compute_110 } from "../g0/mod_110.js";
import { compute_165 } from "../g1/mod_165.js";

export function compute_331(x) {
  let result = x + 331;
  result += compute_165(x);
  result += compute_110(x);
  result += compute_66(x);
  return result;
}

export const DATA_331 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 331) }));
