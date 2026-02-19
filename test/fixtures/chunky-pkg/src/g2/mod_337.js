import { compute_67 } from "../g0/mod_67.js";
import { compute_112 } from "../g0/mod_112.js";
import { compute_168 } from "../g1/mod_168.js";

export function compute_337(x) {
  let result = x + 337;
  result += compute_168(x);
  result += compute_112(x);
  result += compute_67(x);
  return result;
}

export const DATA_337 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 337) }));
