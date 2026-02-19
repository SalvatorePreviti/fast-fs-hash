import { compute_60 } from "../g0/mod_60.js";
import { compute_101 } from "../g0/mod_101.js";
import { compute_151 } from "../g1/mod_151.js";

export function compute_303(x) {
  let result = x + 303;
  result += compute_151(x);
  result += compute_101(x);
  result += compute_60(x);
  return result;
}

export const DATA_303 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 303) }));
