import { compute_99 } from "../g0/mod_99.js";
import { compute_165 } from "../g1/mod_165.js";
import { compute_248 } from "../g1/mod_248.js";

export function compute_496(x) {
  let result = x + 496;
  result += compute_248(x);
  result += compute_165(x);
  result += compute_99(x);
  return result;
}

export const DATA_496 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 496) }));
