import { compute_24 } from "./mod_24.js";
import { compute_40 } from "./mod_40.js";
import { compute_60 } from "./mod_60.js";

export function compute_120(x) {
  let result = x + 120;
  result += compute_60(x);
  result += compute_40(x);
  result += compute_24(x);
  return result;
}

export const DATA_120 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 120) }));
