import { compute_9 } from "./mod_9.js";
import { compute_15 } from "./mod_15.js";
import { compute_22 } from "./mod_22.js";

export function compute_45(x) {
  let result = x + 45;
  result += compute_22(x);
  result += compute_15(x);
  result += compute_9(x);
  return result;
}

export const DATA_45 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 45) }));
