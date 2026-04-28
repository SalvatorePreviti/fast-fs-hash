import { compute_13 } from "./mod_13.js";
import { compute_22 } from "./mod_22.js";
import { compute_33 } from "./mod_33.js";

export function compute_66(x) {
  let result = x + 66;
  result += compute_33(x);
  result += compute_22(x);
  result += compute_13(x);
  return result;
}

export const DATA_66 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 66) }));
