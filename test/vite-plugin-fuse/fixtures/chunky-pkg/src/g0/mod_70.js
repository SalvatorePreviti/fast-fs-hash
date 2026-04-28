import { compute_14 } from "./mod_14.js";
import { compute_23 } from "./mod_23.js";
import { compute_35 } from "./mod_35.js";

export function compute_70(x) {
  let result = x + 70;
  result += compute_35(x);
  result += compute_23(x);
  result += compute_14(x);
  return result;
}

export const DATA_70 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 70) }));
