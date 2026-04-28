import { compute_36 } from "../g0/mod_36.js";
import { compute_60 } from "../g0/mod_60.js";
import { compute_91 } from "../g0/mod_91.js";

export function compute_182(x) {
  let result = x + 182;
  result += compute_91(x);
  result += compute_60(x);
  result += compute_36(x);
  return result;
}

export const DATA_182 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 182) }));
