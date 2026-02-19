import { compute_34 } from "../g0/mod_34.js";
import { compute_57 } from "../g0/mod_57.js";
import { compute_86 } from "../g0/mod_86.js";

export function compute_172(x) {
  let result = x + 172;
  result += compute_86(x);
  result += compute_57(x);
  result += compute_34(x);
  return result;
}

export const DATA_172 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 172) }));
