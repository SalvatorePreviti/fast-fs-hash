import { compute_61 } from "../g0/mod_61.js";
import { compute_102 } from "../g0/mod_102.js";
import { compute_154 } from "../g1/mod_154.js";

export function compute_308(x) {
  let result = x + 308;
  result += compute_154(x);
  result += compute_102(x);
  result += compute_61(x);
  return result;
}

export const DATA_308 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 308) }));
