import { compute_74 } from "../g0/mod_74.js";
import { compute_124 } from "../g0/mod_124.js";
import { compute_186 } from "../g1/mod_186.js";

export function compute_373(x) {
  let result = x + 373;
  result += compute_186(x);
  result += compute_124(x);
  result += compute_74(x);
  return result;
}

export const DATA_373 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 373) }));
