import { compute_50 } from "../g0/mod_50.js";
import { compute_83 } from "../g0/mod_83.js";
import { compute_125 } from "../g0/mod_125.js";

export function compute_250(x) {
  let result = x + 250;
  result += compute_125(x);
  result += compute_83(x);
  result += compute_50(x);
  return result;
}

export const DATA_250 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 250) }));
