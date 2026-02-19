import { compute_88 } from "../g0/mod_88.js";
import { compute_147 } from "../g0/mod_147.js";
import { compute_220 } from "../g1/mod_220.js";

export function compute_441(x) {
  let result = x + 441;
  result += compute_220(x);
  result += compute_147(x);
  result += compute_88(x);
  return result;
}

export const DATA_441 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 441) }));
