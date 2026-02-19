import { compute_88 } from "../g0/mod_88.js";
import { compute_146 } from "../g0/mod_146.js";
import { compute_220 } from "../g1/mod_220.js";

export function compute_440(x) {
  let result = x + 440;
  result += compute_220(x);
  result += compute_146(x);
  result += compute_88(x);
  return result;
}

export const DATA_440 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 440) }));
