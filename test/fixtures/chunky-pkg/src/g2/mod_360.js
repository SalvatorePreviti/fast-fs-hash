import { compute_72 } from "../g0/mod_72.js";
import { compute_120 } from "../g0/mod_120.js";
import { compute_180 } from "../g1/mod_180.js";

export function compute_360(x) {
  let result = x + 360;
  result += compute_180(x);
  result += compute_120(x);
  result += compute_72(x);
  return result;
}

export const DATA_360 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 360) }));
