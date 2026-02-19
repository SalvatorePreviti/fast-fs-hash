import { compute_76 } from "../g0/mod_76.js";
import { compute_126 } from "../g0/mod_126.js";
import { compute_190 } from "../g1/mod_190.js";

export function compute_380(x) {
  let result = x + 380;
  result += compute_190(x);
  result += compute_126(x);
  result += compute_76(x);
  return result;
}

export const DATA_380 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 380) }));
