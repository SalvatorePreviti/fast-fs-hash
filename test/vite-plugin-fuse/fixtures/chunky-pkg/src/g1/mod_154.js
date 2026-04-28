import { compute_30 } from "../g0/mod_30.js";
import { compute_51 } from "../g0/mod_51.js";
import { compute_77 } from "../g0/mod_77.js";

export function compute_154(x) {
  let result = x + 154;
  result += compute_77(x);
  result += compute_51(x);
  result += compute_30(x);
  return result;
}

export const DATA_154 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 154) }));
