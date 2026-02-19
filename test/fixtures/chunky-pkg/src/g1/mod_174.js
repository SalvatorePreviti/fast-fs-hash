import { compute_34 } from "../g0/mod_34.js";
import { compute_58 } from "../g0/mod_58.js";
import { compute_87 } from "../g0/mod_87.js";

export function compute_174(x) {
  let result = x + 174;
  result += compute_87(x);
  result += compute_58(x);
  result += compute_34(x);
  return result;
}

export const DATA_174 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 174) }));
