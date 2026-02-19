import { compute_51 } from "../g0/mod_51.js";
import { compute_85 } from "../g0/mod_85.js";
import { compute_127 } from "../g0/mod_127.js";

export function compute_255(x) {
  let result = x + 255;
  result += compute_127(x);
  result += compute_85(x);
  result += compute_51(x);
  return result;
}

export const DATA_255 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 255) }));
