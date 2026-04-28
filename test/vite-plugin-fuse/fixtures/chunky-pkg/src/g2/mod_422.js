import { compute_84 } from "../g0/mod_84.js";
import { compute_140 } from "../g0/mod_140.js";
import { compute_211 } from "../g1/mod_211.js";

export function compute_422(x) {
  let result = x + 422;
  result += compute_211(x);
  result += compute_140(x);
  result += compute_84(x);
  return result;
}

export const DATA_422 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 422) }));
