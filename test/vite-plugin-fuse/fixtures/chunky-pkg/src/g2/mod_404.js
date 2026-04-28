import { compute_80 } from "../g0/mod_80.js";
import { compute_134 } from "../g0/mod_134.js";
import { compute_202 } from "../g1/mod_202.js";

export function compute_404(x) {
  let result = x + 404;
  result += compute_202(x);
  result += compute_134(x);
  result += compute_80(x);
  return result;
}

export const DATA_404 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 404) }));
