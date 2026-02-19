import { compute_61 } from "../g0/mod_61.js";
import { compute_102 } from "../g0/mod_102.js";
import { compute_153 } from "../g1/mod_153.js";

export function compute_306(x) {
  let result = x + 306;
  result += compute_153(x);
  result += compute_102(x);
  result += compute_61(x);
  return result;
}

export const DATA_306 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 306) }));
