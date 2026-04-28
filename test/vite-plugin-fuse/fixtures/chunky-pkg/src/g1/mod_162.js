import { compute_32 } from "../g0/mod_32.js";
import { compute_54 } from "../g0/mod_54.js";
import { compute_81 } from "../g0/mod_81.js";

export function compute_162(x) {
  let result = x + 162;
  result += compute_81(x);
  result += compute_54(x);
  result += compute_32(x);
  return result;
}

export const DATA_162 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 162) }));
