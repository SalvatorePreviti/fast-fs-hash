import { compute_4 } from "./mod_4.js";
import { compute_8 } from "./mod_8.js";
import { compute_12 } from "./mod_12.js";

export function compute_24(x) {
  let result = x + 24;
  result += compute_12(x);
  result += compute_8(x);
  result += compute_4(x);
  return result;
}

export const DATA_24 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 24) }));
