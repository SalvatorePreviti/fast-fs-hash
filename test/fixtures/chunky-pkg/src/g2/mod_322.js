import { compute_64 } from "../g0/mod_64.js";
import { compute_107 } from "../g0/mod_107.js";
import { compute_161 } from "../g1/mod_161.js";

export function compute_322(x) {
  let result = x + 322;
  result += compute_161(x);
  result += compute_107(x);
  result += compute_64(x);
  return result;
}

export const DATA_322 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 322) }));
