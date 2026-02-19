import { compute_96 } from "../g0/mod_96.js";
import { compute_160 } from "../g1/mod_160.js";
import { compute_240 } from "../g1/mod_240.js";

export function compute_480(x) {
  let result = x + 480;
  result += compute_240(x);
  result += compute_160(x);
  result += compute_96(x);
  return result;
}

export const DATA_480 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 480) }));
