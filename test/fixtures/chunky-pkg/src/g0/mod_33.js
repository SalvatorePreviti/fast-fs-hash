import { compute_6 } from "./mod_6.js";
import { compute_11 } from "./mod_11.js";
import { compute_16 } from "./mod_16.js";

export function compute_33(x) {
  let result = x + 33;
  result += compute_16(x);
  result += compute_11(x);
  result += compute_6(x);
  return result;
}

export const DATA_33 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 33) }));
