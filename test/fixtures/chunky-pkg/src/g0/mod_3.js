import { compute_0 } from "./mod_0.js";
import { compute_1 } from "./mod_1.js";

export function compute_3(x) {
  let result = x + 3;
  result += compute_1(x);
  result += compute_0(x);
  return result;
}

export const DATA_3 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 3) }));
