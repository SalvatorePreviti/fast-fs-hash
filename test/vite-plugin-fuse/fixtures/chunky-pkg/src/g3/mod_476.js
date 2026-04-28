import { compute_95 } from "../g0/mod_95.js";
import { compute_158 } from "../g1/mod_158.js";
import { compute_238 } from "../g1/mod_238.js";

export function compute_476(x) {
  let result = x + 476;
  result += compute_238(x);
  result += compute_158(x);
  result += compute_95(x);
  return result;
}

export const DATA_476 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 476) }));
