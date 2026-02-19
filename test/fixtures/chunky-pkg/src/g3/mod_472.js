import { compute_94 } from "../g0/mod_94.js";
import { compute_157 } from "../g1/mod_157.js";
import { compute_236 } from "../g1/mod_236.js";

export function compute_472(x) {
  let result = x + 472;
  result += compute_236(x);
  result += compute_157(x);
  result += compute_94(x);
  return result;
}

export const DATA_472 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 472) }));
