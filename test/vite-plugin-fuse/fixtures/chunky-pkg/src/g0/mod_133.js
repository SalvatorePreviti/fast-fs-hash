import { compute_26 } from "./mod_26.js";
import { compute_44 } from "./mod_44.js";
import { compute_66 } from "./mod_66.js";

export function compute_133(x) {
  let result = x + 133;
  result += compute_66(x);
  result += compute_44(x);
  result += compute_26(x);
  return result;
}

export const DATA_133 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 133) }));
