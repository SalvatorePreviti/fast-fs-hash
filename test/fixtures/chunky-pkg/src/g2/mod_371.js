import { compute_74 } from "../g0/mod_74.js";
import { compute_123 } from "../g0/mod_123.js";
import { compute_185 } from "../g1/mod_185.js";

export function compute_371(x) {
  let result = x + 371;
  result += compute_185(x);
  result += compute_123(x);
  result += compute_74(x);
  return result;
}

export const DATA_371 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 371) }));
