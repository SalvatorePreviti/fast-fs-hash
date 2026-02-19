import { compute_5 } from "./mod_5.js";
import { compute_8 } from "./mod_8.js";
import { compute_13 } from "./mod_13.js";

export function compute_26(x) {
  let result = x + 26;
  result += compute_13(x);
  result += compute_8(x);
  result += compute_5(x);
  return result;
}

export const DATA_26 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 26) }));
