import { compute_10 } from "./mod_10.js";
import { compute_17 } from "./mod_17.js";
import { compute_26 } from "./mod_26.js";

export function compute_53(x) {
  let result = x + 53;
  result += compute_26(x);
  result += compute_17(x);
  result += compute_10(x);
  return result;
}

export const DATA_53 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 53) }));
