import { compute_42 } from "../g0/mod_42.js";
import { compute_71 } from "../g0/mod_71.js";
import { compute_106 } from "../g0/mod_106.js";

export function compute_213(x) {
  let result = x + 213;
  result += compute_106(x);
  result += compute_71(x);
  result += compute_42(x);
  return result;
}

export const DATA_213 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 213) }));
