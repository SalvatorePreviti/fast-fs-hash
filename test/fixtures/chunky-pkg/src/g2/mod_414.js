import { compute_82 } from "../g0/mod_82.js";
import { compute_138 } from "../g0/mod_138.js";
import { compute_207 } from "../g1/mod_207.js";

export function compute_414(x) {
  let result = x + 414;
  result += compute_207(x);
  result += compute_138(x);
  result += compute_82(x);
  return result;
}

export const DATA_414 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 414) }));
