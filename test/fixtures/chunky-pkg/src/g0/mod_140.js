import { compute_28 } from "./mod_28.js";
import { compute_46 } from "./mod_46.js";
import { compute_70 } from "./mod_70.js";

export function compute_140(x) {
  let result = x + 140;
  result += compute_70(x);
  result += compute_46(x);
  result += compute_28(x);
  return result;
}

export const DATA_140 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 140) }));
