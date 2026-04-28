import { compute_10 } from "./mod_10.js";
import { compute_16 } from "./mod_16.js";
import { compute_25 } from "./mod_25.js";

export function compute_50(x) {
  let result = x + 50;
  result += compute_25(x);
  result += compute_16(x);
  result += compute_10(x);
  return result;
}

export const DATA_50 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 50) }));
