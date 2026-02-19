import { compute_91 } from "../g0/mod_91.js";
import { compute_152 } from "../g1/mod_152.js";
import { compute_228 } from "../g1/mod_228.js";

export function compute_456(x) {
  let result = x + 456;
  result += compute_228(x);
  result += compute_152(x);
  result += compute_91(x);
  return result;
}

export const DATA_456 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 456) }));
