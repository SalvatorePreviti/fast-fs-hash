import { compute_51 } from "../g0/mod_51.js";
import { compute_86 } from "../g0/mod_86.js";
import { compute_129 } from "../g0/mod_129.js";

export function compute_258(x) {
  let result = x + 258;
  result += compute_129(x);
  result += compute_86(x);
  result += compute_51(x);
  return result;
}

export const DATA_258 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 258) }));
