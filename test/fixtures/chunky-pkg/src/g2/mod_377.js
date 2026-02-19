import { compute_75 } from "../g0/mod_75.js";
import { compute_125 } from "../g0/mod_125.js";
import { compute_188 } from "../g1/mod_188.js";

export function compute_377(x) {
  let result = x + 377;
  result += compute_188(x);
  result += compute_125(x);
  result += compute_75(x);
  return result;
}

export const DATA_377 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 377) }));
