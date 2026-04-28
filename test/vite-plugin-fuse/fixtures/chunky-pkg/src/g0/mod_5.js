import { compute_1 } from "./mod_1.js";
import { compute_2 } from "./mod_2.js";

export function compute_5(x) {
  let result = x + 5;
  result += compute_2(x);
  result += compute_1(x);
  return result;
}

export const DATA_5 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 5) }));
