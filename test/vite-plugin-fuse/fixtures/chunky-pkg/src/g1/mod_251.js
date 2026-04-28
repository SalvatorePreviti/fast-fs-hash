import { compute_50 } from "../g0/mod_50.js";
import { compute_83 } from "../g0/mod_83.js";
import { compute_125 } from "../g0/mod_125.js";

export function compute_251(x) {
  let result = x + 251;
  result += compute_125(x);
  result += compute_83(x);
  result += compute_50(x);
  return result;
}

export const DATA_251 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 251) }));
