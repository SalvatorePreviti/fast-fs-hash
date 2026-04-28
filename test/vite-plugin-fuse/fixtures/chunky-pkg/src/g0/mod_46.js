import { compute_9 } from "./mod_9.js";
import { compute_15 } from "./mod_15.js";
import { compute_23 } from "./mod_23.js";

export function compute_46(x) {
  let result = x + 46;
  result += compute_23(x);
  result += compute_15(x);
  result += compute_9(x);
  return result;
}

export const DATA_46 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 46) }));
