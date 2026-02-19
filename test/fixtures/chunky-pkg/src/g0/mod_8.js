import { compute_1 } from "./mod_1.js";
import { compute_2 } from "./mod_2.js";
import { compute_4 } from "./mod_4.js";

export function compute_8(x) {
  let result = x + 8;
  result += compute_4(x);
  result += compute_2(x);
  result += compute_1(x);
  return result;
}

export const DATA_8 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 8) }));
