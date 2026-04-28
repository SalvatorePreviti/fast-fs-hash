import { compute_66 } from "../g0/mod_66.js";
import { compute_111 } from "../g0/mod_111.js";
import { compute_166 } from "../g1/mod_166.js";

export function compute_333(x) {
  let result = x + 333;
  result += compute_166(x);
  result += compute_111(x);
  result += compute_66(x);
  return result;
}

export const DATA_333 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 333) }));
