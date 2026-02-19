import { compute_75 } from "../g0/mod_75.js";
import { compute_125 } from "../g0/mod_125.js";
import { compute_187 } from "../g1/mod_187.js";

export function compute_375(x) {
  let result = x + 375;
  result += compute_187(x);
  result += compute_125(x);
  result += compute_75(x);
  return result;
}

export const DATA_375 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 375) }));
