import { compute_24 } from "./mod_24.js";
import { compute_41 } from "./mod_41.js";
import { compute_62 } from "./mod_62.js";

export function compute_124(x) {
  let result = x + 124;
  result += compute_62(x);
  result += compute_41(x);
  result += compute_24(x);
  return result;
}

export const DATA_124 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 124) }));
