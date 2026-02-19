import { compute_57 } from "../g0/mod_57.js";
import { compute_95 } from "../g0/mod_95.js";
import { compute_143 } from "../g0/mod_143.js";

export function compute_287(x) {
  let result = x + 287;
  result += compute_143(x);
  result += compute_95(x);
  result += compute_57(x);
  return result;
}

export const DATA_287 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 287) }));
