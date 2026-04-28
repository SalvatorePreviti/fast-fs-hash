import { compute_31 } from "../g0/mod_31.js";
import { compute_51 } from "../g0/mod_51.js";
import { compute_77 } from "../g0/mod_77.js";

export function compute_155(x) {
  let result = x + 155;
  result += compute_77(x);
  result += compute_51(x);
  result += compute_31(x);
  return result;
}

export const DATA_155 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 155) }));
