import { compute_38 } from "../g0/mod_38.js";
import { compute_64 } from "../g0/mod_64.js";
import { compute_96 } from "../g0/mod_96.js";

export function compute_192(x) {
  let result = x + 192;
  result += compute_96(x);
  result += compute_64(x);
  result += compute_38(x);
  return result;
}

export const DATA_192 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 192) }));
