import { compute_58 } from "../g0/mod_58.js";
import { compute_97 } from "../g0/mod_97.js";
import { compute_146 } from "../g0/mod_146.js";

export function compute_292(x) {
  let result = x + 292;
  result += compute_146(x);
  result += compute_97(x);
  result += compute_58(x);
  return result;
}

export const DATA_292 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 292) }));
