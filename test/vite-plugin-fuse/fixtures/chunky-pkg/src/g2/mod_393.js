import { compute_78 } from "../g0/mod_78.js";
import { compute_131 } from "../g0/mod_131.js";
import { compute_196 } from "../g1/mod_196.js";

export function compute_393(x) {
  let result = x + 393;
  result += compute_196(x);
  result += compute_131(x);
  result += compute_78(x);
  return result;
}

export const DATA_393 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 393) }));
