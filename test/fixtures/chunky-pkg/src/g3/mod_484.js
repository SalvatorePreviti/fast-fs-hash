import { compute_96 } from "../g0/mod_96.js";
import { compute_161 } from "../g1/mod_161.js";
import { compute_242 } from "../g1/mod_242.js";

export function compute_484(x) {
  let result = x + 484;
  result += compute_242(x);
  result += compute_161(x);
  result += compute_96(x);
  return result;
}

export const DATA_484 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 484) }));
