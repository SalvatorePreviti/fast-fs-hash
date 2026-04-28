import { compute_53 } from "../g0/mod_53.js";
import { compute_88 } from "../g0/mod_88.js";
import { compute_132 } from "../g0/mod_132.js";

export function compute_265(x) {
  let result = x + 265;
  result += compute_132(x);
  result += compute_88(x);
  result += compute_53(x);
  return result;
}

export const DATA_265 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 265) }));
