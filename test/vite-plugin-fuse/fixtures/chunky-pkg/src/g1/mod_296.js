import { compute_59 } from "../g0/mod_59.js";
import { compute_98 } from "../g0/mod_98.js";
import { compute_148 } from "../g0/mod_148.js";

export function compute_296(x) {
  let result = x + 296;
  result += compute_148(x);
  result += compute_98(x);
  result += compute_59(x);
  return result;
}

export const DATA_296 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 296) }));
