import { compute_70 } from "../g0/mod_70.js";
import { compute_116 } from "../g0/mod_116.js";
import { compute_175 } from "../g1/mod_175.js";

export function compute_350(x) {
  let result = x + 350;
  result += compute_175(x);
  result += compute_116(x);
  result += compute_70(x);
  return result;
}

export const DATA_350 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 350) }));
