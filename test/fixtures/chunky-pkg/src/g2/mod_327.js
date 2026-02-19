import { compute_65 } from "../g0/mod_65.js";
import { compute_109 } from "../g0/mod_109.js";
import { compute_163 } from "../g1/mod_163.js";

export function compute_327(x) {
  let result = x + 327;
  result += compute_163(x);
  result += compute_109(x);
  result += compute_65(x);
  return result;
}

export const DATA_327 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 327) }));
