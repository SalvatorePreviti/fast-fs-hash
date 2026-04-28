import { compute_92 } from "../g0/mod_92.js";
import { compute_154 } from "../g1/mod_154.js";
import { compute_232 } from "../g1/mod_232.js";

export function compute_464(x) {
  let result = x + 464;
  result += compute_232(x);
  result += compute_154(x);
  result += compute_92(x);
  return result;
}

export const DATA_464 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 464) }));
