import { compute_50 } from "../g0/mod_50.js";
import { compute_84 } from "../g0/mod_84.js";
import { compute_126 } from "../g0/mod_126.js";

export function compute_253(x) {
  let result = x + 253;
  result += compute_126(x);
  result += compute_84(x);
  result += compute_50(x);
  return result;
}

export const DATA_253 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 253) }));
