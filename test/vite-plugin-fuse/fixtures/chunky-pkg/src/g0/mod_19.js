import { compute_3 } from "./mod_3.js";
import { compute_6 } from "./mod_6.js";
import { compute_9 } from "./mod_9.js";

export function compute_19(x) {
  let result = x + 19;
  result += compute_9(x);
  result += compute_6(x);
  result += compute_3(x);
  return result;
}

export const DATA_19 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 19) }));
