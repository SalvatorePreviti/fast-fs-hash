import { compute_48 } from "../g0/mod_48.js";
import { compute_80 } from "../g0/mod_80.js";
import { compute_120 } from "../g0/mod_120.js";

export function compute_240(x) {
  let result = x + 240;
  result += compute_120(x);
  result += compute_80(x);
  result += compute_48(x);
  return result;
}

export const DATA_240 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 240) }));
