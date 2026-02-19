import { compute_32 } from "../g0/mod_32.js";
import { compute_53 } from "../g0/mod_53.js";
import { compute_80 } from "../g0/mod_80.js";

export function compute_161(x) {
  let result = x + 161;
  result += compute_80(x);
  result += compute_53(x);
  result += compute_32(x);
  return result;
}

export const DATA_161 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 161) }));
