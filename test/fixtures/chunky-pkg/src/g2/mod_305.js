import { compute_61 } from "../g0/mod_61.js";
import { compute_101 } from "../g0/mod_101.js";
import { compute_152 } from "../g1/mod_152.js";

export function compute_305(x) {
  let result = x + 305;
  result += compute_152(x);
  result += compute_101(x);
  result += compute_61(x);
  return result;
}

export const DATA_305 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 305) }));
