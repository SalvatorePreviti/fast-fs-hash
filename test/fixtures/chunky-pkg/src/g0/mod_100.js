import { compute_20 } from "./mod_20.js";
import { compute_33 } from "./mod_33.js";
import { compute_50 } from "./mod_50.js";

export function compute_100(x) {
  let result = x + 100;
  result += compute_50(x);
  result += compute_33(x);
  result += compute_20(x);
  return result;
}

export const DATA_100 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 100) }));
