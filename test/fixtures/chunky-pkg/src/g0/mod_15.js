import { compute_3 } from "./mod_3.js";
import { compute_5 } from "./mod_5.js";
import { compute_7 } from "./mod_7.js";

export function compute_15(x) {
  let result = x + 15;
  result += compute_7(x);
  result += compute_5(x);
  result += compute_3(x);
  return result;
}

export const DATA_15 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 15) }));
