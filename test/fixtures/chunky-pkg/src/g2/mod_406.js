import { compute_81 } from "../g0/mod_81.js";
import { compute_135 } from "../g0/mod_135.js";
import { compute_203 } from "../g1/mod_203.js";

export function compute_406(x) {
  let result = x + 406;
  result += compute_203(x);
  result += compute_135(x);
  result += compute_81(x);
  return result;
}

export const DATA_406 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 406) }));
