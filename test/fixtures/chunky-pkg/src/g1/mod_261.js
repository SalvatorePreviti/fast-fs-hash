import { compute_52 } from "../g0/mod_52.js";
import { compute_87 } from "../g0/mod_87.js";
import { compute_130 } from "../g0/mod_130.js";

export function compute_261(x) {
  let result = x + 261;
  result += compute_130(x);
  result += compute_87(x);
  result += compute_52(x);
  return result;
}

export const DATA_261 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 261) }));
