import { compute_90 } from "../g0/mod_90.js";
import { compute_151 } from "../g1/mod_151.js";
import { compute_227 } from "../g1/mod_227.js";

export function compute_454(x) {
  let result = x + 454;
  result += compute_227(x);
  result += compute_151(x);
  result += compute_90(x);
  return result;
}

export const DATA_454 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 454) }));
