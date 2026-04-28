import { compute_81 } from "../g0/mod_81.js";
import { compute_135 } from "../g0/mod_135.js";
import { compute_202 } from "../g1/mod_202.js";

export function compute_405(x) {
  let result = x + 405;
  result += compute_202(x);
  result += compute_135(x);
  result += compute_81(x);
  return result;
}

export const DATA_405 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 405) }));
