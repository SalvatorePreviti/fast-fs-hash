import { compute_25 } from "./mod_25.js";
import { compute_42 } from "./mod_42.js";
import { compute_64 } from "./mod_64.js";

export function compute_128(x) {
  let result = x + 128;
  result += compute_64(x);
  result += compute_42(x);
  result += compute_25(x);
  return result;
}

export const DATA_128 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 128) }));
