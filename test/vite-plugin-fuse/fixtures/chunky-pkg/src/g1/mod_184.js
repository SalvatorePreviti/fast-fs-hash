import { compute_36 } from "../g0/mod_36.js";
import { compute_61 } from "../g0/mod_61.js";
import { compute_92 } from "../g0/mod_92.js";

export function compute_184(x) {
  let result = x + 184;
  result += compute_92(x);
  result += compute_61(x);
  result += compute_36(x);
  return result;
}

export const DATA_184 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 184) }));
