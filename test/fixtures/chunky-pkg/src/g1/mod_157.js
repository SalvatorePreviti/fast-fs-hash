import { compute_31 } from "../g0/mod_31.js";
import { compute_52 } from "../g0/mod_52.js";
import { compute_78 } from "../g0/mod_78.js";

export function compute_157(x) {
  let result = x + 157;
  result += compute_78(x);
  result += compute_52(x);
  result += compute_31(x);
  return result;
}

export const DATA_157 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 157) }));
