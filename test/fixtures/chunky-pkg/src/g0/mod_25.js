import { compute_5 } from "./mod_5.js";
import { compute_8 } from "./mod_8.js";
import { compute_12 } from "./mod_12.js";

export function compute_25(x) {
  let result = x + 25;
  result += compute_12(x);
  result += compute_8(x);
  result += compute_5(x);
  return result;
}

export const DATA_25 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 25) }));
