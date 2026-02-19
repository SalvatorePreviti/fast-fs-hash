import { compute_77 } from "../g0/mod_77.js";
import { compute_128 } from "../g0/mod_128.js";
import { compute_193 } from "../g1/mod_193.js";

export function compute_386(x) {
  let result = x + 386;
  result += compute_193(x);
  result += compute_128(x);
  result += compute_77(x);
  return result;
}

export const DATA_386 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 386) }));
