import { compute_20 } from "./mod_20.js";
import { compute_34 } from "./mod_34.js";
import { compute_51 } from "./mod_51.js";

export function compute_102(x) {
  let result = x + 102;
  result += compute_51(x);
  result += compute_34(x);
  result += compute_20(x);
  return result;
}

export const DATA_102 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 102) }));
