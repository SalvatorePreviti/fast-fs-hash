import { compute_73 } from "../g0/mod_73.js";
import { compute_121 } from "../g0/mod_121.js";
import { compute_182 } from "../g1/mod_182.js";

export function compute_365(x) {
  let result = x + 365;
  result += compute_182(x);
  result += compute_121(x);
  result += compute_73(x);
  return result;
}

export const DATA_365 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 365) }));
