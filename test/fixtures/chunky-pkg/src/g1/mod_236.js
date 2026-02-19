import { compute_47 } from "../g0/mod_47.js";
import { compute_78 } from "../g0/mod_78.js";
import { compute_118 } from "../g0/mod_118.js";

export function compute_236(x) {
  let result = x + 236;
  result += compute_118(x);
  result += compute_78(x);
  result += compute_47(x);
  return result;
}

export const DATA_236 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 236) }));
