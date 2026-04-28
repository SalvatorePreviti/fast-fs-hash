import { compute_82 } from "../g0/mod_82.js";
import { compute_137 } from "../g0/mod_137.js";
import { compute_206 } from "../g1/mod_206.js";

export function compute_413(x) {
  let result = x + 413;
  result += compute_206(x);
  result += compute_137(x);
  result += compute_82(x);
  return result;
}

export const DATA_413 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 413) }));
