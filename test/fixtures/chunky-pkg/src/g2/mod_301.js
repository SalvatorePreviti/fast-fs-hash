import { compute_60 } from "../g0/mod_60.js";
import { compute_100 } from "../g0/mod_100.js";
import { compute_150 } from "../g1/mod_150.js";

export function compute_301(x) {
  let result = x + 301;
  result += compute_150(x);
  result += compute_100(x);
  result += compute_60(x);
  return result;
}

export const DATA_301 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 301) }));
