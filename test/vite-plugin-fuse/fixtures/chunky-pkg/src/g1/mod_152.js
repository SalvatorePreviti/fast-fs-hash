import { compute_30 } from "../g0/mod_30.js";
import { compute_50 } from "../g0/mod_50.js";
import { compute_76 } from "../g0/mod_76.js";

export function compute_152(x) {
  let result = x + 152;
  result += compute_76(x);
  result += compute_50(x);
  result += compute_30(x);
  return result;
}

export const DATA_152 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 152) }));
