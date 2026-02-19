import { compute_52 } from "../g0/mod_52.js";
import { compute_87 } from "../g0/mod_87.js";
import { compute_131 } from "../g0/mod_131.js";

export function compute_263(x) {
  let result = x + 263;
  result += compute_131(x);
  result += compute_87(x);
  result += compute_52(x);
  return result;
}

export const DATA_263 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 263) }));
