import { compute_51 } from "../g0/mod_51.js";
import { compute_85 } from "../g0/mod_85.js";
import { compute_128 } from "../g0/mod_128.js";

export function compute_257(x) {
  let result = x + 257;
  result += compute_128(x);
  result += compute_85(x);
  result += compute_51(x);
  return result;
}

export const DATA_257 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 257) }));
