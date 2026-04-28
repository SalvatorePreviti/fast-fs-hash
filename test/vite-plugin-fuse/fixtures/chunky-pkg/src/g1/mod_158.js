import { compute_31 } from "../g0/mod_31.js";
import { compute_52 } from "../g0/mod_52.js";
import { compute_79 } from "../g0/mod_79.js";

export function compute_158(x) {
  let result = x + 158;
  result += compute_79(x);
  result += compute_52(x);
  result += compute_31(x);
  return result;
}

export const DATA_158 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 158) }));
