import { compute_67 } from "../g0/mod_67.js";
import { compute_112 } from "../g0/mod_112.js";
import { compute_169 } from "../g1/mod_169.js";

export function compute_338(x) {
  let result = x + 338;
  result += compute_169(x);
  result += compute_112(x);
  result += compute_67(x);
  return result;
}

export const DATA_338 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 338) }));
