import { compute_44 } from "../g0/mod_44.js";
import { compute_73 } from "../g0/mod_73.js";
import { compute_110 } from "../g0/mod_110.js";

export function compute_221(x) {
  let result = x + 221;
  result += compute_110(x);
  result += compute_73(x);
  result += compute_44(x);
  return result;
}

export const DATA_221 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 221) }));
