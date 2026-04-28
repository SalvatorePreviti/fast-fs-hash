import { compute_62 } from "../g0/mod_62.js";
import { compute_104 } from "../g0/mod_104.js";
import { compute_156 } from "../g1/mod_156.js";

export function compute_312(x) {
  let result = x + 312;
  result += compute_156(x);
  result += compute_104(x);
  result += compute_62(x);
  return result;
}

export const DATA_312 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 312) }));
