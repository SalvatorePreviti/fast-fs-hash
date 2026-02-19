import { compute_84 } from "../g0/mod_84.js";
import { compute_140 } from "../g0/mod_140.js";
import { compute_210 } from "../g1/mod_210.js";

export function compute_421(x) {
  let result = x + 421;
  result += compute_210(x);
  result += compute_140(x);
  result += compute_84(x);
  return result;
}

export const DATA_421 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 421) }));
