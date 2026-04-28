import { compute_74 } from "../g0/mod_74.js";
import { compute_124 } from "../g0/mod_124.js";
import { compute_187 } from "../g1/mod_187.js";

export function compute_374(x) {
  let result = x + 374;
  result += compute_187(x);
  result += compute_124(x);
  result += compute_74(x);
  return result;
}

export const DATA_374 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 374) }));
