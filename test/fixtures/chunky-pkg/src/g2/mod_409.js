import { compute_81 } from "../g0/mod_81.js";
import { compute_136 } from "../g0/mod_136.js";
import { compute_204 } from "../g1/mod_204.js";

export function compute_409(x) {
  let result = x + 409;
  result += compute_204(x);
  result += compute_136(x);
  result += compute_81(x);
  return result;
}

export const DATA_409 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 409) }));
