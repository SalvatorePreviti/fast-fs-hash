import { compute_59 } from "../g0/mod_59.js";
import { compute_99 } from "../g0/mod_99.js";
import { compute_149 } from "../g0/mod_149.js";

export function compute_298(x) {
  let result = x + 298;
  result += compute_149(x);
  result += compute_99(x);
  result += compute_59(x);
  return result;
}

export const DATA_298 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 298) }));
