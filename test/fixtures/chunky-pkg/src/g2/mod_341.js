import { compute_68 } from "../g0/mod_68.js";
import { compute_113 } from "../g0/mod_113.js";
import { compute_170 } from "../g1/mod_170.js";

export function compute_341(x) {
  let result = x + 341;
  result += compute_170(x);
  result += compute_113(x);
  result += compute_68(x);
  return result;
}

export const DATA_341 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 341) }));
