import { compute_12 } from "./mod_12.js";
import { compute_20 } from "./mod_20.js";
import { compute_30 } from "./mod_30.js";

export function compute_60(x) {
  let result = x + 60;
  result += compute_30(x);
  result += compute_20(x);
  result += compute_12(x);
  return result;
}

export const DATA_60 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 60) }));
