import { compute_94 } from "../g0/mod_94.js";
import { compute_157 } from "../g1/mod_157.js";
import { compute_236 } from "../g1/mod_236.js";

export function compute_473(x) {
  let result = x + 473;
  result += compute_236(x);
  result += compute_157(x);
  result += compute_94(x);
  return result;
}

export const DATA_473 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 473) }));
