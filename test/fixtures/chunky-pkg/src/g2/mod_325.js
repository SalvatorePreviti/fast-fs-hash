import { compute_65 } from "../g0/mod_65.js";
import { compute_108 } from "../g0/mod_108.js";
import { compute_162 } from "../g1/mod_162.js";

export function compute_325(x) {
  let result = x + 325;
  result += compute_162(x);
  result += compute_108(x);
  result += compute_65(x);
  return result;
}

export const DATA_325 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 325) }));
