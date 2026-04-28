import { compute_12 } from "./mod_12.js";
import { compute_21 } from "./mod_21.js";
import { compute_32 } from "./mod_32.js";

export function compute_64(x) {
  let result = x + 64;
  result += compute_32(x);
  result += compute_21(x);
  result += compute_12(x);
  return result;
}

export const DATA_64 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 64) }));
