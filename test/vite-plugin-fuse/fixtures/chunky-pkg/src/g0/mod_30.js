import { compute_6 } from "./mod_6.js";
import { compute_10 } from "./mod_10.js";
import { compute_15 } from "./mod_15.js";

export function compute_30(x) {
  let result = x + 30;
  result += compute_15(x);
  result += compute_10(x);
  result += compute_6(x);
  return result;
}

export const DATA_30 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 30) }));
