import { compute_6 } from "./mod_6.js";
import { compute_10 } from "./mod_10.js";
import { compute_16 } from "./mod_16.js";

export function compute_32(x) {
  let result = x + 32;
  result += compute_16(x);
  result += compute_10(x);
  result += compute_6(x);
  return result;
}

export const DATA_32 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 32) }));
