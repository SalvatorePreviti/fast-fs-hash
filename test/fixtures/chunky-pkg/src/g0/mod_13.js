import { compute_2 } from "./mod_2.js";
import { compute_4 } from "./mod_4.js";
import { compute_6 } from "./mod_6.js";

export function compute_13(x) {
  let result = x + 13;
  result += compute_6(x);
  result += compute_4(x);
  result += compute_2(x);
  return result;
}

export const DATA_13 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 13) }));
