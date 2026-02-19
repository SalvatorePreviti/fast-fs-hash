import { compute_96 } from "../g0/mod_96.js";
import { compute_160 } from "../g1/mod_160.js";
import { compute_240 } from "../g1/mod_240.js";

export function compute_481(x) {
  let result = x + 481;
  result += compute_240(x);
  result += compute_160(x);
  result += compute_96(x);
  return result;
}

export const DATA_481 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 481) }));
