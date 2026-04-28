import { compute_54 } from "../g0/mod_54.js";
import { compute_90 } from "../g0/mod_90.js";
import { compute_135 } from "../g0/mod_135.js";

export function compute_270(x) {
  let result = x + 270;
  result += compute_135(x);
  result += compute_90(x);
  result += compute_54(x);
  return result;
}

export const DATA_270 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 270) }));
