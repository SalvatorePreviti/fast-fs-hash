import { compute_72 } from "../g0/mod_72.js";
import { compute_121 } from "../g0/mod_121.js";
import { compute_182 } from "../g1/mod_182.js";

export function compute_364(x) {
  let result = x + 364;
  result += compute_182(x);
  result += compute_121(x);
  result += compute_72(x);
  return result;
}

export const DATA_364 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 364) }));
