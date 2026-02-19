import { compute_93 } from "../g0/mod_93.js";
import { compute_155 } from "../g1/mod_155.js";
import { compute_233 } from "../g1/mod_233.js";

export function compute_466(x) {
  let result = x + 466;
  result += compute_233(x);
  result += compute_155(x);
  result += compute_93(x);
  return result;
}

export const DATA_466 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 466) }));
