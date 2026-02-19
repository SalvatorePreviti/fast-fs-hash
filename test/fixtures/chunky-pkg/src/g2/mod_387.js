import { compute_77 } from "../g0/mod_77.js";
import { compute_129 } from "../g0/mod_129.js";
import { compute_193 } from "../g1/mod_193.js";

export function compute_387(x) {
  let result = x + 387;
  result += compute_193(x);
  result += compute_129(x);
  result += compute_77(x);
  return result;
}

export const DATA_387 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 387) }));
