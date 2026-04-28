import { compute_52 } from "../g0/mod_52.js";
import { compute_86 } from "../g0/mod_86.js";
import { compute_130 } from "../g0/mod_130.js";

export function compute_260(x) {
  let result = x + 260;
  result += compute_130(x);
  result += compute_86(x);
  result += compute_52(x);
  return result;
}

export const DATA_260 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 260) }));
