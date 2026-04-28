import { compute_0 } from "./mod_0.js";
import { compute_1 } from "./mod_1.js";
import { compute_2 } from "./mod_2.js";

export function compute_4(x) {
  let result = x + 4;
  result += compute_2(x);
  result += compute_1(x);
  result += compute_0(x);
  return result;
}

export const DATA_4 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 4) }));
