import { compute_92 } from "../g0/mod_92.js";
import { compute_153 } from "../g1/mod_153.js";
import { compute_230 } from "../g1/mod_230.js";

export function compute_460(x) {
  let result = x + 460;
  result += compute_230(x);
  result += compute_153(x);
  result += compute_92(x);
  return result;
}

export const DATA_460 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 460) }));
