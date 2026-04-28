import { compute_58 } from "../g0/mod_58.js";
import { compute_96 } from "../g0/mod_96.js";
import { compute_145 } from "../g0/mod_145.js";

export function compute_290(x) {
  let result = x + 290;
  result += compute_145(x);
  result += compute_96(x);
  result += compute_58(x);
  return result;
}

export const DATA_290 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 290) }));
