import { compute_59 } from "../g0/mod_59.js";
import { compute_99 } from "../g0/mod_99.js";
import { compute_148 } from "../g0/mod_148.js";

export function compute_297(x) {
  let result = x + 297;
  result += compute_148(x);
  result += compute_99(x);
  result += compute_59(x);
  return result;
}

export const DATA_297 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 297) }));
