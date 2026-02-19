import { compute_91 } from "../g0/mod_91.js";
import { compute_152 } from "../g1/mod_152.js";
import { compute_229 } from "../g1/mod_229.js";

export function compute_458(x) {
  let result = x + 458;
  result += compute_229(x);
  result += compute_152(x);
  result += compute_91(x);
  return result;
}

export const DATA_458 = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + 458) }));
