import { compute_72 } from "../g0/mod_72.js";
import { compute_120 } from "../g0/mod_120.js";
import { compute_181 } from "../g1/mod_181.js";

export function compute_362(x) {
  let result = x + 362;
  result += compute_181(x);
  result += compute_120(x);
  result += compute_72(x);
  return result;
}

export const DATA_362 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 362) }));
