import { compute_32 } from "../g0/mod_32.js";
import { compute_54 } from "../g0/mod_54.js";
import { compute_82 } from "../g0/mod_82.js";

export function compute_164(x) {
  let result = x + 164;
  result += compute_82(x);
  result += compute_54(x);
  result += compute_32(x);
  return result;
}

export const DATA_164 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 164) }));
