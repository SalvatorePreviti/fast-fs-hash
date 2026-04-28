import { compute_79 } from "../g0/mod_79.js";
import { compute_132 } from "../g0/mod_132.js";
import { compute_198 } from "../g1/mod_198.js";

export function compute_396(x) {
  let result = x + 396;
  result += compute_198(x);
  result += compute_132(x);
  result += compute_79(x);
  return result;
}

export const DATA_396 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 396) }));
