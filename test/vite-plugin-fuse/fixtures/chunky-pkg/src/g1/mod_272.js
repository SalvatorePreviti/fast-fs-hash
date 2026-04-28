import { compute_54 } from "../g0/mod_54.js";
import { compute_90 } from "../g0/mod_90.js";
import { compute_136 } from "../g0/mod_136.js";

export function compute_272(x) {
  let result = x + 272;
  result += compute_136(x);
  result += compute_90(x);
  result += compute_54(x);
  return result;
}

export const DATA_272 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 272) }));
