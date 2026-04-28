import { compute_26 } from "./mod_26.js";
import { compute_44 } from "./mod_44.js";
import { compute_67 } from "./mod_67.js";

export function compute_134(x) {
  let result = x + 134;
  result += compute_67(x);
  result += compute_44(x);
  result += compute_26(x);
  return result;
}

export const DATA_134 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 134) }));
