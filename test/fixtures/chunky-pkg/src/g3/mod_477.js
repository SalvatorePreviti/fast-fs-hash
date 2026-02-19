import { compute_95 } from "../g0/mod_95.js";
import { compute_159 } from "../g1/mod_159.js";
import { compute_238 } from "../g1/mod_238.js";

export function compute_477(x) {
  let result = x + 477;
  result += compute_238(x);
  result += compute_159(x);
  result += compute_95(x);
  return result;
}

export const DATA_477 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 477) }));
