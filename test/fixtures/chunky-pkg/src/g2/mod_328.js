import { compute_65 } from "../g0/mod_65.js";
import { compute_109 } from "../g0/mod_109.js";
import { compute_164 } from "../g1/mod_164.js";

export function compute_328(x) {
  let result = x + 328;
  result += compute_164(x);
  result += compute_109(x);
  result += compute_65(x);
  return result;
}

export const DATA_328 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 328) }));
