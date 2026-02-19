import { compute_4 } from "./mod_4.js";
import { compute_7 } from "./mod_7.js";
import { compute_10 } from "./mod_10.js";

export function compute_21(x) {
  let result = x + 21;
  result += compute_10(x);
  result += compute_7(x);
  result += compute_4(x);
  return result;
}

export const DATA_21 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 21) }));
