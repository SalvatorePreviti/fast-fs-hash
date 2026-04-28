import { compute_56 } from "../g0/mod_56.js";
import { compute_93 } from "../g0/mod_93.js";
import { compute_140 } from "../g0/mod_140.js";

export function compute_280(x) {
  let result = x + 280;
  result += compute_140(x);
  result += compute_93(x);
  result += compute_56(x);
  return result;
}

export const DATA_280 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 280) }));
