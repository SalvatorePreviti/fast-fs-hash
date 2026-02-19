import { compute_53 } from "../g0/mod_53.js";
import { compute_88 } from "../g0/mod_88.js";
import { compute_133 } from "../g0/mod_133.js";

export function compute_266(x) {
  let result = x + 266;
  result += compute_133(x);
  result += compute_88(x);
  result += compute_53(x);
  return result;
}

export const DATA_266 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 266) }));
