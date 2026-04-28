import { compute_16 } from "./mod_16.js";
import { compute_26 } from "./mod_26.js";
import { compute_40 } from "./mod_40.js";

export function compute_80(x) {
  let result = x + 80;
  result += compute_40(x);
  result += compute_26(x);
  result += compute_16(x);
  return result;
}

export const DATA_80 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 80) }));
