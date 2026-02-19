import { compute_13 } from "./mod_13.js";
import { compute_21 } from "./mod_21.js";
import { compute_32 } from "./mod_32.js";

export function compute_65(x) {
  let result = x + 65;
  result += compute_32(x);
  result += compute_21(x);
  result += compute_13(x);
  return result;
}

export const DATA_65 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 65) }));
