import { compute_8 } from "./mod_8.js";
import { compute_13 } from "./mod_13.js";
import { compute_20 } from "./mod_20.js";

export function compute_40(x) {
  let result = x + 40;
  result += compute_20(x);
  result += compute_13(x);
  result += compute_8(x);
  return result;
}

export const DATA_40 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 40) }));
