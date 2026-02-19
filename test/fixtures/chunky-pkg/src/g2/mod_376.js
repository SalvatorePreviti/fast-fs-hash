import { compute_75 } from "../g0/mod_75.js";
import { compute_125 } from "../g0/mod_125.js";
import { compute_188 } from "../g1/mod_188.js";

export function compute_376(x) {
  let result = x + 376;
  result += compute_188(x);
  result += compute_125(x);
  result += compute_75(x);
  return result;
}

export const DATA_376 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 376) }));
