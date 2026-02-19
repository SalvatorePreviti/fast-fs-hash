import { compute_26 } from "./mod_26.js";
import { compute_43 } from "./mod_43.js";
import { compute_65 } from "./mod_65.js";

export function compute_130(x) {
  let result = x + 130;
  result += compute_65(x);
  result += compute_43(x);
  result += compute_26(x);
  return result;
}

export const DATA_130 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 130) }));
