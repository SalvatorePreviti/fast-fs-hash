import { compute_2 } from "./mod_2.js";
import { compute_3 } from "./mod_3.js";
import { compute_5 } from "./mod_5.js";

export function compute_11(x) {
  let result = x + 11;
  result += compute_5(x);
  result += compute_3(x);
  result += compute_2(x);
  return result;
}

export const DATA_11 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 11) }));
