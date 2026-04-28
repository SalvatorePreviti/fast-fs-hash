import { compute_72 } from "../g0/mod_72.js";
import { compute_121 } from "../g0/mod_121.js";
import { compute_181 } from "../g1/mod_181.js";

export function compute_363(x) {
  let result = x + 363;
  result += compute_181(x);
  result += compute_121(x);
  result += compute_72(x);
  return result;
}

export const DATA_363 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 363) }));
