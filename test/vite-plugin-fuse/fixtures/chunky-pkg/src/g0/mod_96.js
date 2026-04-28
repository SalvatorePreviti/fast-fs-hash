import { compute_19 } from "./mod_19.js";
import { compute_32 } from "./mod_32.js";
import { compute_48 } from "./mod_48.js";

export function compute_96(x) {
  let result = x + 96;
  result += compute_48(x);
  result += compute_32(x);
  result += compute_19(x);
  return result;
}

export const DATA_96 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 96) }));
