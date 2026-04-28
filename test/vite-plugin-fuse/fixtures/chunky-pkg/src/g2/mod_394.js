import { compute_78 } from "../g0/mod_78.js";
import { compute_131 } from "../g0/mod_131.js";
import { compute_197 } from "../g1/mod_197.js";

export function compute_394(x) {
  let result = x + 394;
  result += compute_197(x);
  result += compute_131(x);
  result += compute_78(x);
  return result;
}

export const DATA_394 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 394) }));
