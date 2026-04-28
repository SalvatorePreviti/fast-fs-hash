import { compute_90 } from "../g0/mod_90.js";
import { compute_150 } from "../g1/mod_150.js";
import { compute_226 } from "../g1/mod_226.js";

export function compute_452(x) {
  let result = x + 452;
  result += compute_226(x);
  result += compute_150(x);
  result += compute_90(x);
  return result;
}

export const DATA_452 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 452) }));
