import { compute_65 } from "../g0/mod_65.js";
import { compute_108 } from "../g0/mod_108.js";
import { compute_163 } from "../g1/mod_163.js";

export function compute_326(x) {
  let result = x + 326;
  result += compute_163(x);
  result += compute_108(x);
  result += compute_65(x);
  return result;
}

export const DATA_326 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 326) }));
