import { compute_7 } from "./mod_7.js";
import { compute_12 } from "./mod_12.js";
import { compute_19 } from "./mod_19.js";

export function compute_38(x) {
  let result = x + 38;
  result += compute_19(x);
  result += compute_12(x);
  result += compute_7(x);
  return result;
}

export const DATA_38 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 38) }));
