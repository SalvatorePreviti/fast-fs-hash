import { compute_95 } from "../g0/mod_95.js";
import { compute_159 } from "../g1/mod_159.js";
import { compute_239 } from "../g1/mod_239.js";

export function compute_478(x) {
  let result = x + 478;
  result += compute_239(x);
  result += compute_159(x);
  result += compute_95(x);
  return result;
}

export const DATA_478 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 478) }));
