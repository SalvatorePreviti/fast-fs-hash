import { compute_1 } from "./mod_1.js";
import { compute_3 } from "./mod_3.js";
import { compute_4 } from "./mod_4.js";

export function compute_9(x) {
  let result = x + 9;
  result += compute_4(x);
  result += compute_3(x);
  result += compute_1(x);
  return result;
}

export const DATA_9 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 9) }));
