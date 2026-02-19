import { compute_80 } from "../g0/mod_80.js";
import { compute_134 } from "../g0/mod_134.js";
import { compute_201 } from "../g1/mod_201.js";

export function compute_403(x) {
  let result = x + 403;
  result += compute_201(x);
  result += compute_134(x);
  result += compute_80(x);
  return result;
}

export const DATA_403 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 403) }));
