import { compute_7 } from "./mod_7.js";
import { compute_12 } from "./mod_12.js";
import { compute_18 } from "./mod_18.js";

export function compute_36(x) {
  let result = x + 36;
  result += compute_18(x);
  result += compute_12(x);
  result += compute_7(x);
  return result;
}

export const DATA_36 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 36) }));
