import { compute_36 } from "../g0/mod_36.js";
import { compute_60 } from "../g0/mod_60.js";
import { compute_90 } from "../g0/mod_90.js";

export function compute_181(x) {
  let result = x + 181;
  result += compute_90(x);
  result += compute_60(x);
  result += compute_36(x);
  return result;
}

export const DATA_181 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 181) }));
