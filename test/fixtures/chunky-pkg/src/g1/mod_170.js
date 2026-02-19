import { compute_34 } from "../g0/mod_34.js";
import { compute_56 } from "../g0/mod_56.js";
import { compute_85 } from "../g0/mod_85.js";

export function compute_170(x) {
  let result = x + 170;
  result += compute_85(x);
  result += compute_56(x);
  result += compute_34(x);
  return result;
}

export const DATA_170 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 170) }));
