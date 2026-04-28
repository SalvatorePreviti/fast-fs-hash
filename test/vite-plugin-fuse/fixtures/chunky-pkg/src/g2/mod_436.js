import { compute_87 } from "../g0/mod_87.js";
import { compute_145 } from "../g0/mod_145.js";
import { compute_218 } from "../g1/mod_218.js";

export function compute_436(x) {
  let result = x + 436;
  result += compute_218(x);
  result += compute_145(x);
  result += compute_87(x);
  return result;
}

export const DATA_436 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 436) }));
