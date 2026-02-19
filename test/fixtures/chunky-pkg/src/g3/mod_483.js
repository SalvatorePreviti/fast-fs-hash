import { compute_96 } from "../g0/mod_96.js";
import { compute_161 } from "../g1/mod_161.js";
import { compute_241 } from "../g1/mod_241.js";

export function compute_483(x) {
  let result = x + 483;
  result += compute_241(x);
  result += compute_161(x);
  result += compute_96(x);
  return result;
}

export const DATA_483 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 483) }));
