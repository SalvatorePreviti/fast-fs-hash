import { compute_70 } from "../g0/mod_70.js";
import { compute_117 } from "../g0/mod_117.js";
import { compute_175 } from "../g1/mod_175.js";

export function compute_351(x) {
  let result = x + 351;
  result += compute_175(x);
  result += compute_117(x);
  result += compute_70(x);
  return result;
}

export const DATA_351 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 351) }));
