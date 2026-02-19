import { compute_79 } from "../g0/mod_79.js";
import { compute_133 } from "../g0/mod_133.js";
import { compute_199 } from "../g1/mod_199.js";

export function compute_399(x) {
  let result = x + 399;
  result += compute_199(x);
  result += compute_133(x);
  result += compute_79(x);
  return result;
}

export const DATA_399 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 399) }));
