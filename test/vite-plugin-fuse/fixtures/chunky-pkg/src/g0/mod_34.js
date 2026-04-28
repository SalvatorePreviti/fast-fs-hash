import { compute_6 } from "./mod_6.js";
import { compute_11 } from "./mod_11.js";
import { compute_17 } from "./mod_17.js";

export function compute_34(x) {
  let result = x + 34;
  result += compute_17(x);
  result += compute_11(x);
  result += compute_6(x);
  return result;
}

export const DATA_34 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 34) }));
