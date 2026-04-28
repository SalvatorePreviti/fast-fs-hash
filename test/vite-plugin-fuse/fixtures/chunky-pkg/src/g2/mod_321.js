import { compute_64 } from "../g0/mod_64.js";
import { compute_107 } from "../g0/mod_107.js";
import { compute_160 } from "../g1/mod_160.js";

export function compute_321(x) {
  let result = x + 321;
  result += compute_160(x);
  result += compute_107(x);
  result += compute_64(x);
  return result;
}

export const DATA_321 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 321) }));
