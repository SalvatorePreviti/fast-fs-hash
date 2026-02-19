import { compute_23 } from "./mod_23.js";
import { compute_38 } from "./mod_38.js";
import { compute_58 } from "./mod_58.js";

export function compute_116(x) {
  let result = x + 116;
  result += compute_58(x);
  result += compute_38(x);
  result += compute_23(x);
  return result;
}

export const DATA_116 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 116) }));
