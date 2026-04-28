import { compute_90 } from "../g0/mod_90.js";
import { compute_150 } from "../g1/mod_150.js";
import { compute_225 } from "../g1/mod_225.js";

export function compute_450(x) {
  let result = x + 450;
  result += compute_225(x);
  result += compute_150(x);
  result += compute_90(x);
  return result;
}

export const DATA_450 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 450) }));
