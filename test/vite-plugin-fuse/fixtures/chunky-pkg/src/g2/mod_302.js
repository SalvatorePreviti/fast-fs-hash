import { compute_60 } from "../g0/mod_60.js";
import { compute_100 } from "../g0/mod_100.js";
import { compute_151 } from "../g1/mod_151.js";

export function compute_302(x) {
  let result = x + 302;
  result += compute_151(x);
  result += compute_100(x);
  result += compute_60(x);
  return result;
}

export const DATA_302 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 302) }));
