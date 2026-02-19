import { compute_78 } from "../g0/mod_78.js";
import { compute_130 } from "../g0/mod_130.js";
import { compute_196 } from "../g1/mod_196.js";

export function compute_392(x) {
  let result = x + 392;
  result += compute_196(x);
  result += compute_130(x);
  result += compute_78(x);
  return result;
}

export const DATA_392 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 392) }));
