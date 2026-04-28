import { compute_51 } from "../g0/mod_51.js";
import { compute_85 } from "../g0/mod_85.js";
import { compute_128 } from "../g0/mod_128.js";

export function compute_256(x) {
  let result = x + 256;
  result += compute_128(x);
  result += compute_85(x);
  result += compute_51(x);
  return result;
}

export const DATA_256 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 256) }));
