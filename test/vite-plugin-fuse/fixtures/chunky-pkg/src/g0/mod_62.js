import { compute_12 } from "./mod_12.js";
import { compute_20 } from "./mod_20.js";
import { compute_31 } from "./mod_31.js";

export function compute_62(x) {
  let result = x + 62;
  result += compute_31(x);
  result += compute_20(x);
  result += compute_12(x);
  return result;
}

export const DATA_62 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 62) }));
