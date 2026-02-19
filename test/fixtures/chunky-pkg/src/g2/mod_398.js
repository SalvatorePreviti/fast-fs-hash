import { compute_79 } from "../g0/mod_79.js";
import { compute_132 } from "../g0/mod_132.js";
import { compute_199 } from "../g1/mod_199.js";

export function compute_398(x) {
  let result = x + 398;
  result += compute_199(x);
  result += compute_132(x);
  result += compute_79(x);
  return result;
}

export const DATA_398 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 398) }));
