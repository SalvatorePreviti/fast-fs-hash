import { compute_28 } from "./mod_28.js";
import { compute_47 } from "./mod_47.js";
import { compute_70 } from "./mod_70.js";

export function compute_141(x) {
  let result = x + 141;
  result += compute_70(x);
  result += compute_47(x);
  result += compute_28(x);
  return result;
}

export const DATA_141 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 141) }));
