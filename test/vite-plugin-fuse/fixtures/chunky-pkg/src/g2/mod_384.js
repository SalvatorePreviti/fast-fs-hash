import { compute_76 } from "../g0/mod_76.js";
import { compute_128 } from "../g0/mod_128.js";
import { compute_192 } from "../g1/mod_192.js";

export function compute_384(x) {
  let result = x + 384;
  result += compute_192(x);
  result += compute_128(x);
  result += compute_76(x);
  return result;
}

export const DATA_384 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 384) }));
