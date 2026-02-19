import { compute_70 } from "../g0/mod_70.js";
import { compute_117 } from "../g0/mod_117.js";
import { compute_176 } from "../g1/mod_176.js";

export function compute_352(x) {
  let result = x + 352;
  result += compute_176(x);
  result += compute_117(x);
  result += compute_70(x);
  return result;
}

export const DATA_352 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 352) }));
