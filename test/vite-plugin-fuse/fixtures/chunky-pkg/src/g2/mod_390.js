import { compute_78 } from "../g0/mod_78.js";
import { compute_130 } from "../g0/mod_130.js";
import { compute_195 } from "../g1/mod_195.js";

export function compute_390(x) {
  let result = x + 390;
  result += compute_195(x);
  result += compute_130(x);
  result += compute_78(x);
  return result;
}

export const DATA_390 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 390) }));
