import { compute_39 } from "../g0/mod_39.js";
import { compute_65 } from "../g0/mod_65.js";
import { compute_98 } from "../g0/mod_98.js";

export function compute_196(x) {
  let result = x + 196;
  result += compute_98(x);
  result += compute_65(x);
  result += compute_39(x);
  return result;
}

export const DATA_196 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 196) }));
