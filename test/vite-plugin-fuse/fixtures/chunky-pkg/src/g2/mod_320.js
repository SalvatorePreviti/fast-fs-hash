import { compute_64 } from "../g0/mod_64.js";
import { compute_106 } from "../g0/mod_106.js";
import { compute_160 } from "../g1/mod_160.js";

export function compute_320(x) {
  let result = x + 320;
  result += compute_160(x);
  result += compute_106(x);
  result += compute_64(x);
  return result;
}

export const DATA_320 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 320) }));
