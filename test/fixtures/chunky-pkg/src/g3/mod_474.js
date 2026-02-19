import { compute_94 } from "../g0/mod_94.js";
import { compute_158 } from "../g1/mod_158.js";
import { compute_237 } from "../g1/mod_237.js";

export function compute_474(x) {
  let result = x + 474;
  result += compute_237(x);
  result += compute_158(x);
  result += compute_94(x);
  return result;
}

export const DATA_474 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 474) }));
