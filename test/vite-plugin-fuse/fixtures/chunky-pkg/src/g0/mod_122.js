import { compute_24 } from "./mod_24.js";
import { compute_40 } from "./mod_40.js";
import { compute_61 } from "./mod_61.js";

export function compute_122(x) {
  let result = x + 122;
  result += compute_61(x);
  result += compute_40(x);
  result += compute_24(x);
  return result;
}

export const DATA_122 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 122) }));
