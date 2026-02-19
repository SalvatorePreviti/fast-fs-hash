import { compute_4 } from "./mod_4.js";
import { compute_6 } from "./mod_6.js";
import { compute_10 } from "./mod_10.js";

export function compute_20(x) {
  let result = x + 20;
  result += compute_10(x);
  result += compute_6(x);
  result += compute_4(x);
  return result;
}

export const DATA_20 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 20) }));
