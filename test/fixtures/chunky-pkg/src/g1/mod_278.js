import { compute_55 } from "../g0/mod_55.js";
import { compute_92 } from "../g0/mod_92.js";
import { compute_139 } from "../g0/mod_139.js";

export function compute_278(x) {
  let result = x + 278;
  result += compute_139(x);
  result += compute_92(x);
  result += compute_55(x);
  return result;
}

export const DATA_278 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 278) }));
