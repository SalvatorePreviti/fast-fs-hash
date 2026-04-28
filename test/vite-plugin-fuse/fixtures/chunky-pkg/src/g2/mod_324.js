import { compute_64 } from "../g0/mod_64.js";
import { compute_108 } from "../g0/mod_108.js";
import { compute_162 } from "../g1/mod_162.js";

export function compute_324(x) {
  let result = x + 324;
  result += compute_162(x);
  result += compute_108(x);
  result += compute_64(x);
  return result;
}

export const DATA_324 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 324) }));
