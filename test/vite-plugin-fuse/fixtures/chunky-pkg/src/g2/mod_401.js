import { compute_80 } from "../g0/mod_80.js";
import { compute_133 } from "../g0/mod_133.js";
import { compute_200 } from "../g1/mod_200.js";

export function compute_401(x) {
  let result = x + 401;
  result += compute_200(x);
  result += compute_133(x);
  result += compute_80(x);
  return result;
}

export const DATA_401 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 401) }));
