import { compute_1 } from "./mod_1.js";
import { compute_2 } from "./mod_2.js";
import { compute_3 } from "./mod_3.js";

export function compute_6(x) {
  let result = x + 6;
  result += compute_3(x);
  result += compute_2(x);
  result += compute_1(x);
  return result;
}

export const DATA_6 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 6) }));
