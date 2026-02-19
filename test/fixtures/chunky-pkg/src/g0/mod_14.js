import { compute_2 } from "./mod_2.js";
import { compute_4 } from "./mod_4.js";
import { compute_7 } from "./mod_7.js";

export function compute_14(x) {
  let result = x + 14;
  result += compute_7(x);
  result += compute_4(x);
  result += compute_2(x);
  return result;
}

export const DATA_14 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 14) }));
