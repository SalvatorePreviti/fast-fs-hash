import { compute_60 } from "../g0/mod_60.js";
import { compute_101 } from "../g0/mod_101.js";
import { compute_152 } from "../g1/mod_152.js";

export function compute_304(x) {
  let result = x + 304;
  result += compute_152(x);
  result += compute_101(x);
  result += compute_60(x);
  return result;
}

export const DATA_304 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 304) }));
