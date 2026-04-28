import { compute_11 } from "./mod_11.js";
import { compute_18 } from "./mod_18.js";
import { compute_28 } from "./mod_28.js";

export function compute_56(x) {
  let result = x + 56;
  result += compute_28(x);
  result += compute_18(x);
  result += compute_11(x);
  return result;
}

export const DATA_56 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 56) }));
