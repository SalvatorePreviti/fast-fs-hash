import { compute_4 } from "./mod_4.js";
import { compute_7 } from "./mod_7.js";
import { compute_11 } from "./mod_11.js";

export function compute_23(x) {
  let result = x + 23;
  result += compute_11(x);
  result += compute_7(x);
  result += compute_4(x);
  return result;
}

export const DATA_23 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 23) }));
