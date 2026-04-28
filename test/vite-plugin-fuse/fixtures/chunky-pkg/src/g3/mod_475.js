import { compute_95 } from "../g0/mod_95.js";
import { compute_158 } from "../g1/mod_158.js";
import { compute_237 } from "../g1/mod_237.js";

export function compute_475(x) {
  let result = x + 475;
  result += compute_237(x);
  result += compute_158(x);
  result += compute_95(x);
  return result;
}

export const DATA_475 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 475) }));
