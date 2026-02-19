import { compute_86 } from "../g0/mod_86.js";
import { compute_144 } from "../g0/mod_144.js";
import { compute_216 } from "../g1/mod_216.js";

export function compute_432(x) {
  let result = x + 432;
  result += compute_216(x);
  result += compute_144(x);
  result += compute_86(x);
  return result;
}

export const DATA_432 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 432) }));
