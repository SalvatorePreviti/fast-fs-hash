import { compute_76 } from "../g0/mod_76.js";
import { compute_127 } from "../g0/mod_127.js";
import { compute_190 } from "../g1/mod_190.js";

export function compute_381(x) {
  let result = x + 381;
  result += compute_190(x);
  result += compute_127(x);
  result += compute_76(x);
  return result;
}

export const DATA_381 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 381) }));
